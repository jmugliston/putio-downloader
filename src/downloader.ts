import { access, mkdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { FastifyBaseLogger } from 'fastify'
import type { Putio, PutioFile } from './putio.ts'

export interface Downloader {
  /** Queues a put.io item; returns false if it is already queued. */
  enqueue(id: number): boolean
  /** Queues every root item that isn't already queued or downloaded. */
  syncRoot(): Promise<void>
  /** Resolves once the queue is empty. */
  idle(): Promise<void>
}

interface DownloaderOptions {
  downloadDir: string
  deleteAfterDownload: boolean
  log: FastifyBaseLogger
  /** Once aborted, queued items are skipped (in-flight requests are aborted by the client). */
  signal?: AbortSignal
}

const STAGING = '.incomplete'

/** Where items are downloaded before being moved, complete, into the download dir. */
export const stagingDir = (downloadDir: string) => join(downloadDir, STAGING)

/** Turns a put.io name into a single safe path segment (no traversal, no separators). */
export function safeName(name: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = name.replace(/[/\\\x00]/g, '_').trim()
  return ['', '.', '..', STAGING].includes(cleaned) ? `_${cleaned}` : cleaned
}

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false
  )

/** Creates the download dir and empties the staging dir left by a previous run. */
export async function prepareDirs(downloadDir: string): Promise<void> {
  await rm(stagingDir(downloadDir), { recursive: true, force: true })
  await mkdir(stagingDir(downloadDir), { recursive: true })
}

export function createDownloader(
  putio: Putio,
  { downloadDir, deleteAfterDownload, log, signal }: DownloaderOptions
): Downloader {
  const pending = new Set<number>()
  let queue = Promise.resolve()

  async function fetchItem(file: PutioFile, dest: string): Promise<void> {
    if (!file.isFolder) return putio.download(file.id, dest)
    await mkdir(dest)
    for (const child of await putio.listFiles(file.id)) {
      await fetchItem(child, join(dest, safeName(child.name)))
    }
  }

  async function processItem(id: number) {
    if (signal?.aborted) return
    const file = await putio.getFile(id)
    const name = safeName(file.name)
    const itemLog = log.child({ fileId: id, name })
    const target = join(downloadDir, name)
    if (await exists(target)) {
      itemLog.info('Already downloaded, skipping')
      return
    }

    const staging = join(stagingDir(downloadDir), name)
    itemLog.info('Download started')
    try {
      await rm(staging, { recursive: true, force: true })
      await fetchItem(file, staging)
      // Same filesystem, so the finished item appears in one atomic step.
      await rename(staging, target)
    } finally {
      await rm(staging, { recursive: true, force: true })
    }
    itemLog.info('Download finished')

    if (deleteAfterDownload) {
      await putio.deleteFile(id)
      itemLog.info('Deleted from put.io')
    }
  }

  function enqueue(id: number) {
    if (pending.has(id)) return false
    pending.add(id)
    queue = queue
      .then(() => processItem(id))
      .catch((err: unknown) => {
        if (signal?.aborted) log.warn({ fileId: id }, 'Download interrupted')
        else log.error({ err, fileId: id }, 'Download failed')
      })
      .finally(() => pending.delete(id))
    return true
  }

  return {
    enqueue,

    async syncRoot() {
      try {
        for (const file of await putio.listFiles(0)) {
          if (pending.has(file.id)) continue
          if (await exists(join(downloadDir, safeName(file.name)))) continue
          enqueue(file.id)
        }
      } catch (err) {
        log.error({ err }, 'Failed to list put.io files')
      }
    },

    idle: () => queue,
  }
}
