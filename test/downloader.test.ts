import assert from 'node:assert/strict'
import {
  appendFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  stat,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, it } from 'node:test'
import { crc32 } from 'node:zlib'
import Fastify from 'fastify'
import { createDownloader, prepareDirs, safeName } from '../src/downloader.ts'
import { PutioError, type Putio, type PutioFile } from '../src/putio.ts'

const log = Fastify({ logger: { level: 'silent' } }).log

/** A fake put.io holding an in-memory tree: `children` maps folder id -> items. */
function fakePutio(
  files: PutioFile[],
  children: Record<number, number[]> = {},
) {
  const byId = new Map(files.map((f) => [f.id, f]))
  const calls = {
    download: [] as number[],
    offsets: [] as number[],
    deleted: [] as number[],
  }
  /** Always fails. */
  const failing = new Set<number>()
  /** Fails this many more times, after writing half the file. */
  const failTimes = new Map<number, number>()
  /** Writes one byte too few. */
  const truncated = new Set<number>()
  /** Writes the right number of bytes, but the wrong ones, this many more times. */
  const corrupt = new Map<number, number>()
  /** File contents; defaults to `contents of <id>`. */
  const bodies = new Map<number, string>()
  const body = (id: number) => bodies.get(id) ?? `contents of ${String(id)}`
  const get = (id: number) => {
    const file = byId.get(id)
    if (!file) throw new Error(`no file ${String(id)}`)
    return file
  }
  const putio: Putio = {
    getFile: (id) => Promise.resolve(get(id)),
    listFiles: (parentId) =>
      Promise.resolve((children[parentId] ?? []).map(get)),
    async download(id, dest, offset = 0) {
      calls.download.push(id)
      calls.offsets.push(offset)
      if (failing.has(id)) throw new Error('boom')
      const rest = body(id).slice(offset)
      const write = (data: string) =>
        offset > 0 ? appendFile(dest, data) : writeFile(dest, data)
      const left = failTimes.get(id) ?? 0
      if (left > 0) {
        failTimes.set(id, left - 1)
        await write(rest.slice(0, Math.floor(rest.length / 2)))
        throw new Error('connection reset')
      }
      const bad = corrupt.get(id) ?? 0
      if (bad > 0) {
        corrupt.set(id, bad - 1)
        await write('x'.repeat(rest.length))
        return
      }
      await write(truncated.has(id) ? rest.slice(0, -1) : rest)
    },
    deleteFile(id) {
      calls.deleted.push(id)
      return Promise.resolve()
    },
  }
  return { putio, calls, failing, failTimes, truncated, corrupt, bodies }
}

const file = (
  id: number,
  name: string,
  isFolder = false,
  size?: number,
  checksum?: number,
): PutioFile => ({ id, name, isFolder, size, crc32: checksum })

/** A file whose put.io size matches the fake's default contents. */
const sized = (id: number, name: string) =>
  file(id, name, false, `contents of ${String(id)}`.length)

/** A sized file whose put.io CRC32 also matches the fake's default contents. */
const checked = (id: number, name: string) => {
  const contents = `contents of ${String(id)}`
  return file(id, name, false, contents.length, crc32(contents))
}

describe('downloader', () => {
  // Default layout: the staging dir is DOWNLOAD_DIR/.incomplete.
  let dir = ''
  let incomplete = ''
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'downloader-'))
    incomplete = join(dir, '.incomplete')
    await prepareDirs(dir, incomplete)
  })

  const make = (
    putio: Putio,
    overrides: Partial<Parameters<typeof createDownloader>[1]> = {},
  ) =>
    createDownloader(putio, {
      downloadDir: dir,
      incompleteDir: incomplete,
      deleteAfterDownload: false,
      retries: 2,
      retryDelayMs: () => 0,
      log,
      ...overrides,
    })

  it('downloads a single file into the download dir', async () => {
    const { putio, calls } = fakePutio([file(1, 'movie.mkv')])
    const downloader = make(putio)
    assert.equal(downloader.enqueue(1), true)
    await downloader.idle()
    assert.equal(
      await readFile(join(dir, 'movie.mkv'), 'utf8'),
      'contents of 1',
    )
    assert.deepEqual(await readdir(incomplete), [])
    assert.deepEqual(calls.deleted, [])
  })

  it('downloads a nested folder and moves it into place whole', async () => {
    const { putio } = fakePutio(
      [
        file(1, 'Show', true),
        file(2, 'Season 1', true),
        file(3, 'e01.mkv'),
        file(4, 'info.nfo'),
      ],
      { 1: [2, 4], 2: [3] },
    )
    const downloader = make(putio)
    downloader.enqueue(1)
    await downloader.idle()
    assert.equal(
      await readFile(join(dir, 'Show', 'Season 1', 'e01.mkv'), 'utf8'),
      'contents of 3',
    )
    assert.equal(
      await readFile(join(dir, 'Show', 'info.nfo'), 'utf8'),
      'contents of 4',
    )
  })

  it('ignores an id that is already queued', async () => {
    const { putio, calls } = fakePutio([file(1, 'a')])
    const downloader = make(putio)
    assert.equal(downloader.enqueue(1), true)
    assert.equal(downloader.enqueue(1), false)
    await downloader.idle()
    assert.deepEqual(calls.download, [1])
  })

  it('cleans up a failed download and carries on with the queue', async () => {
    const { putio, failing } = fakePutio(
      [file(1, 'Broken', true), file(2, 'ok.mkv'), file(3, 'bad.mkv')],
      { 1: [2, 3] },
    )
    failing.add(3)
    const downloader = make(putio)
    downloader.enqueue(1)
    downloader.enqueue(2)
    await downloader.idle()
    assert.deepEqual(await readdir(dir), ['.incomplete', 'ok.mkv'])
    assert.deepEqual(await readdir(incomplete), [])
  })

  it('deletes from put.io only when enabled and the download succeeded', async () => {
    const { putio, calls, failing } = fakePutio([file(1, 'a'), file(2, 'b')])
    failing.add(2)
    const downloader = make(putio, { deleteAfterDownload: true })
    downloader.enqueue(1)
    downloader.enqueue(2)
    await downloader.idle()
    assert.deepEqual(calls.deleted, [1])
  })

  it('skips an item that is already in the download dir', async () => {
    const { putio, calls } = fakePutio([file(1, 'a')])
    await writeFile(join(dir, 'a'), 'existing')
    const downloader = make(putio, { deleteAfterDownload: true })
    downloader.enqueue(1)
    await downloader.idle()
    assert.deepEqual(calls.download, [])
    assert.deepEqual(calls.deleted, [])
    assert.equal(await readFile(join(dir, 'a'), 'utf8'), 'existing')
  })

  it('syncRoot queues only root items not already downloaded', async () => {
    const { putio, calls } = fakePutio(
      [file(1, 'done'), file(2, 'new'), file(3, 'Folder', true)],
      { 0: [1, 2, 3] },
    )
    await mkdir(join(dir, 'done'))
    const downloader = make(putio)
    await downloader.syncRoot()
    await downloader.idle()
    assert.deepEqual(calls.download, [2])
    await downloader.syncRoot()
    await downloader.idle()
    assert.deepEqual(calls.download, [2])
  })

  it('syncRoot logs, rather than throws, when put.io fails', async () => {
    const { putio } = fakePutio([])
    putio.listFiles = () => Promise.reject(new Error('down'))
    await make(putio).syncRoot()
  })

  it('keeps put.io names inside the download dir', async () => {
    const { putio } = fakePutio([file(1, '../evil')])
    const downloader = make(putio)
    downloader.enqueue(1)
    await downloader.idle()
    assert.deepEqual(await readdir(dir), ['.._evil', '.incomplete'])
  })

  it('skips queued items once aborted', async () => {
    const { putio, calls } = fakePutio([file(1, 'a')])
    const controller = new AbortController()
    controller.abort()
    const downloader = make(putio, { signal: controller.signal })
    downloader.enqueue(1)
    await downloader.idle()
    assert.deepEqual(calls.download, [])
  })

  it('never lets an item replace the staging dir', async () => {
    const { putio, calls } = fakePutio([file(1, '.incomplete')])
    const downloader = make(putio)
    downloader.enqueue(1)
    await downloader.idle()
    assert.deepEqual(calls.download, [])
  })

  it('replaces leftovers from an interrupted attempt', async () => {
    const { putio } = fakePutio([file(1, 'Show', true), file(2, 'e01')], {
      1: [2],
    })
    await mkdir(join(incomplete, 'Show'))
    await writeFile(join(incomplete, 'Show', 'stale.part'), 'old')
    const downloader = make(putio)
    downloader.enqueue(1)
    await downloader.idle()
    assert.deepEqual(await readdir(join(dir, 'Show')), ['e01'])
  })

  it('retries a failed download and resumes the partial file', async () => {
    const { putio, calls, failTimes } = fakePutio([sized(1, 'movie.mkv')])
    failTimes.set(1, 1)
    const downloader = make(putio)
    downloader.enqueue(1)
    await downloader.idle()
    assert.equal(
      await readFile(join(dir, 'movie.mkv'), 'utf8'),
      'contents of 1',
    )
    assert.deepEqual(calls.offsets, [0, 6])
  })

  it('resumes a folder without downloading finished files again', async () => {
    const { putio, calls, failTimes } = fakePutio(
      [file(1, 'Show', true), sized(2, 'e01'), sized(3, 'e02')],
      { 1: [2, 3] },
    )
    failTimes.set(3, 1)
    const downloader = make(putio)
    downloader.enqueue(1)
    await downloader.idle()
    assert.deepEqual(calls.download, [2, 3, 3])
    assert.deepEqual(await readdir(join(dir, 'Show')), ['e01', 'e02'])
  })

  it('restarts a file whose size put.io did not report', async () => {
    const { putio, calls, failTimes } = fakePutio([file(1, 'a')])
    failTimes.set(1, 1)
    const downloader = make(putio)
    downloader.enqueue(1)
    await downloader.idle()
    assert.deepEqual(calls.offsets, [0, 0])
    assert.equal(await readFile(join(dir, 'a'), 'utf8'), 'contents of 1')
  })

  it('gives up after the configured retries', async () => {
    const { putio, calls, failing } = fakePutio([sized(1, 'a')])
    failing.add(1)
    const downloader = make(putio, { retries: 3, deleteAfterDownload: true })
    downloader.enqueue(1)
    await downloader.idle()
    assert.deepEqual(calls.download, [1, 1, 1, 1])
    assert.deepEqual(calls.deleted, [])
    assert.deepEqual(await readdir(dir), ['.incomplete'])
    assert.deepEqual(await readdir(incomplete), [])
  })

  it('does not retry a permanent put.io error', async () => {
    const { putio, calls } = fakePutio([sized(1, 'a')])
    putio.download = (id) => {
      calls.download.push(id)
      return Promise.reject(new PutioError('gone', { status: 404 }))
    }
    const downloader = make(putio)
    downloader.enqueue(1)
    await downloader.idle()
    assert.deepEqual(calls.download, [1])
  })

  it('retries looking up the item', async () => {
    const { putio, calls } = fakePutio([sized(1, 'a')])
    const getFile = putio.getFile.bind(putio)
    let failures = 1
    putio.getFile = (id) =>
      failures-- > 0
        ? Promise.reject(new PutioError('busy', { status: 503 }))
        : getFile(id)
    const downloader = make(putio)
    downloader.enqueue(1)
    await downloader.idle()
    assert.deepEqual(calls.download, [1])
  })

  it('rejects a download smaller than put.io reported', async () => {
    const { putio, calls, truncated } = fakePutio([sized(1, 'a')])
    truncated.add(1)
    const downloader = make(putio, { retries: 1, deleteAfterDownload: true })
    downloader.enqueue(1)
    await downloader.idle()
    // The bad file is discarded, so the retry starts again from 0.
    assert.deepEqual(calls.offsets, [0, 0])
    assert.deepEqual(calls.deleted, [])
    assert.deepEqual(await readdir(dir), ['.incomplete'])
    assert.deepEqual(await readdir(incomplete), [])
  })

  it('accepts a file whose CRC32 matches put.io', async () => {
    const { putio, calls, failTimes } = fakePutio([checked(1, 'a')])
    failTimes.set(1, 1)
    const downloader = make(putio)
    downloader.enqueue(1)
    await downloader.idle()
    // Checked over the whole file, including the resumed part.
    assert.deepEqual(calls.offsets, [0, 6])
    assert.equal(await readFile(join(dir, 'a'), 'utf8'), 'contents of 1')
  })

  it('re-downloads a file whose CRC32 does not match', async () => {
    const { putio, calls, corrupt } = fakePutio([checked(1, 'a')])
    corrupt.set(1, 1)
    const downloader = make(putio)
    downloader.enqueue(1)
    await downloader.idle()
    assert.deepEqual(calls.offsets, [0, 0])
    assert.equal(await readFile(join(dir, 'a'), 'utf8'), 'contents of 1')
  })

  it('never moves a corrupted file into place', async () => {
    const { putio, calls, corrupt } = fakePutio([checked(1, 'a')])
    corrupt.set(1, 9)
    const downloader = make(putio, { deleteAfterDownload: true })
    downloader.enqueue(1)
    await downloader.idle()
    assert.deepEqual(calls.deleted, [])
    assert.deepEqual(await readdir(dir), ['.incomplete'])
    assert.deepEqual(await readdir(incomplete), [])
  })

  it('downloads an empty file', async () => {
    const { putio, calls, bodies } = fakePutio([file(1, 'empty', false, 0)])
    bodies.set(1, '')
    const downloader = make(putio)
    downloader.enqueue(1)
    await downloader.idle()
    assert.deepEqual(calls.download, [1])
    assert.equal(await readFile(join(dir, 'empty'), 'utf8'), '')
  })

  it('stops waiting to retry on shutdown', async () => {
    const { putio, calls, failing } = fakePutio([sized(1, 'a'), sized(2, 'b')])
    failing.add(1)
    const controller = new AbortController()
    const downloader = make(putio, {
      retryDelayMs: () => 60_000,
      signal: controller.signal,
    })
    downloader.enqueue(1)
    downloader.enqueue(2)
    setTimeout(() => {
      controller.abort()
    }, 20)
    await downloader.idle()
    assert.deepEqual(calls.download, [1])
    assert.deepEqual(await readdir(incomplete), [])
  })

  it('stages outside the download dir when INCOMPLETE_DIR is a sibling', async () => {
    const root = await mkdtemp(join(tmpdir(), 'downloader-'))
    const downloadDir = join(root, 'download')
    const incompleteDir = join(root, 'incomplete')
    await prepareDirs(downloadDir, incompleteDir)
    const { putio } = fakePutio([file(1, 'movie.mkv')])
    const downloader = make(putio, { downloadDir, incompleteDir })
    downloader.enqueue(1)
    await downloader.idle()
    assert.deepEqual(await readdir(downloadDir), ['movie.mkv'])
    assert.deepEqual(await readdir(incompleteDir), [])
  })
})

describe('prepareDirs', () => {
  it('rejects directories on different filesystems', async (t) => {
    const shm = await stat('/dev/shm').catch(() => undefined)
    if (!shm || shm.dev === (await stat(tmpdir())).dev) {
      t.skip('needs /dev/shm on a separate filesystem')
      return
    }
    const downloadDir = await mkdtemp(join(tmpdir(), 'downloader-'))
    const incompleteDir = await mkdtemp('/dev/shm/downloader-')
    await assert.rejects(
      prepareDirs(downloadDir, incompleteDir),
      /must be on the same filesystem/,
    )
  })
})

describe('safeName', () => {
  for (const [input, expected] of [
    ['Movie (2024).mkv', 'Movie (2024).mkv'],
    ['a/b\\c', 'a_b_c'],
    ['..', '_..'],
    ['.', '_.'],
    ['  ', '_'],
  ] as const) {
    it(`${JSON.stringify(input)} -> ${JSON.stringify(expected)}`, () => {
      assert.equal(safeName(input), expected)
    })
  }
})
