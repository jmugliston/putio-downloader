import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, it } from 'node:test'
import Fastify from 'fastify'
import {
  createDownloader,
  prepareDirs,
  safeName,
  stagingDir,
} from '../src/downloader.ts'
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
      await writeFile(dest, `contents of ${String(id)}`)
    },
    deleteFile(id) {
      calls.deleted.push(id)
      return Promise.resolve()
    },
  }
  return { putio, calls, failing }
}

const file = (id: number, name: string, isFolder = false): PutioFile => ({
  id,
  name,
  isFolder,
})

describe('downloader', () => {
  let dir = ''
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'downloader-'))
    await prepareDirs(dir)
  })

  const make = (putio: Putio, deleteAfterDownload = false) =>
    createDownloader(putio, { downloadDir: dir, deleteAfterDownload, log })

  it('downloads a single file into the download dir', async () => {
    const { putio, calls } = fakePutio([file(1, 'movie.mkv')])
    const downloader = make(putio)
    assert.equal(downloader.enqueue(1), true)
    await downloader.idle()
    assert.equal(
      await readFile(join(dir, 'movie.mkv'), 'utf8'),
      'contents of 1'
    )
    assert.deepEqual(await readdir(stagingDir(dir)), [])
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
    assert.deepEqual(await readdir(stagingDir(dir)), [])
  })

  it('deletes from put.io only when enabled and the download succeeded', async () => {
    const { putio, calls, failing } = fakePutio([file(1, 'a'), file(2, 'b')])
    failing.add(2)
    const downloader = make(putio, true)
    downloader.enqueue(1)
    downloader.enqueue(2)
    await downloader.idle()
    assert.deepEqual(calls.deleted, [1])
  })

  it('skips an item that is already in the download dir', async () => {
    const { putio, calls } = fakePutio([file(1, 'a')])
    await writeFile(join(dir, 'a'), 'existing')
    const downloader = make(putio, true)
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
    const downloader = createDownloader(putio, {
      downloadDir: dir,
      deleteAfterDownload: false,
      log,
      signal: controller.signal,
    })
    downloader.enqueue(1)
    await downloader.idle()
    assert.deepEqual(calls.download, [])
  })
})

describe('safeName', () => {
  for (const [input, expected] of [
    ['Movie (2024).mkv', 'Movie (2024).mkv'],
    ['a/b\\c', 'a_b_c'],
    ['..', '_..'],
    ['.', '_.'],
    ['  ', '_'],
    ['.incomplete', '_.incomplete'],
  ] as const) {
    it(`${JSON.stringify(input)} -> ${JSON.stringify(expected)}`, () => {
      assert.equal(safeName(input), expected)
    })
  }
})
