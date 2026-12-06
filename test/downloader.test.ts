import assert from 'node:assert/strict'
import {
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
import Fastify from 'fastify'
import { createDownloader, prepareDirs, safeName } from '../src/downloader.ts'
import type { Putio, PutioFile } from '../src/putio.ts'

const log = Fastify({ logger: { level: 'silent' } }).log

/** A fake put.io holding an in-memory tree: `children` maps folder id -> items. */
function fakePutio(
  files: PutioFile[],
  children: Record<number, number[]> = {}
) {
  const byId = new Map(files.map((f) => [f.id, f]))
  const calls = { download: [] as number[], deleted: [] as number[] }
  const failing = new Set<number>()
  /** Writes one byte too few. */
  const truncated = new Set<number>()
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
    async download(id, dest) {
      calls.download.push(id)
      if (failing.has(id)) throw new Error('boom')
      await writeFile(
        dest,
        truncated.has(id) ? body(id).slice(0, -1) : body(id)
      )
    },
    deleteFile(id) {
      calls.deleted.push(id)
      return Promise.resolve()
    },
  }
  return { putio, calls, failing, truncated, bodies }
}

const file = (
  id: number,
  name: string,
  isFolder = false,
  size?: number
): PutioFile => ({ id, name, isFolder, size })

/** A file whose put.io size matches the fake's default contents. */
const sized = (id: number, name: string) =>
  file(id, name, false, `contents of ${String(id)}`.length)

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
    overrides: Partial<Parameters<typeof createDownloader>[1]> = {}
  ) =>
    createDownloader(putio, {
      downloadDir: dir,
      incompleteDir: incomplete,
      deleteAfterDownload: false,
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
      'contents of 1'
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
      { 1: [2, 4], 2: [3] }
    )
    const downloader = make(putio)
    downloader.enqueue(1)
    await downloader.idle()
    assert.equal(
      await readFile(join(dir, 'Show', 'Season 1', 'e01.mkv'), 'utf8'),
      'contents of 3'
    )
    assert.equal(
      await readFile(join(dir, 'Show', 'info.nfo'), 'utf8'),
      'contents of 4'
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
      { 1: [2, 3] }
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
      { 0: [1, 2, 3] }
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

  it('checks the size put.io reported', async () => {
    const { putio } = fakePutio([sized(1, 'a')])
    const downloader = make(putio)
    downloader.enqueue(1)
    await downloader.idle()
    assert.equal(await readFile(join(dir, 'a'), 'utf8'), 'contents of 1')
  })

  it('rejects a download smaller than put.io reported', async () => {
    const { putio, calls, truncated } = fakePutio([sized(1, 'a')])
    truncated.add(1)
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
      /must be on the same filesystem/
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
