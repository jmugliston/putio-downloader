import { access, mkdir, rename, rm, stat } from 'node:fs/promises'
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
  /** Staging dir; items are moved from here into downloadDir once complete. */
  incompleteDir: string
  deleteAfterDownload: boolean
  log: FastifyBaseLogger
  /** Once aborted, queued items are skipped (in-flight requests are aborted by the client). */
  signal?: AbortSignal
}

/** Turns a put.io name into a single safe path segment (no traversal, no separators). */
export function safeName(name: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = name.replace(/[/\\\x00]/g, '_').trim()
  return ['', '.', '..'].includes(cleaned) ? `_${cleaned}` : cleaned
}

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false
  )

/**
 * Creates both directories and checks they share a filesystem, so moving a
 * finished item is a single atomic rename (no partial files ever visible).
 */
export async function prepareDirs(
  downloadDir: string,
  incompleteDir: string
): Promise<void> {
  await mkdir(downloadDir, { recursive: true })
  await mkdir(incompleteDir, { recursive: true })
  const [download, incomplete] = await Promise.all([
    stat(downloadDir),
    stat(incompleteDir),
  ])
  if (download.dev !== incomplete.dev) {
    throw new Error(
      `${incompleteDir} and ${downloadDir} must be on the same filesystem (in Docker, mount one parent directory)`
    )
  }
}

export function createDownloader(
  putio: Putio,
  {
    downloadDir,
    incompleteDir,
    deleteAfterDownload,
    log,
    signal,
  }: DownloaderOptions
): Downloader {
  const pending = new Set<number>()
  let queue = Promise.resolve()
  /** Where an item ends up; existing items count as downloaded. */
  const targetFor = (name: string) => join(downloadDir, safeName(name))

  async function fetchItem(file: PutioFile, dest: string): Promise<void> {
    if (!file.isFolder) {
      await putio.download(file.id, dest)
      // Guards against a truncated body reaching the download dir.
      const got = (await stat(dest)).size
      if (file.size !== undefined && got !== file.size) {
        throw new Error(
          `Size mismatch for ${file.name}: expected ${String(file.size)} bytes, got ${String(got)}`
        )
      }
      return
    }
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
    const target = targetFor(file.name)
    const staging = join(incompleteDir, name)
    // Also covers a name that resolves to the staging dir, which always exists.
    if (await exists(target)) {
      itemLog.info('Already downloaded, skipping')
      return
    }

    itemLog.info('Download started')
    try {
      // Clears anything left by an earlier interrupted attempt.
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
          // Pre-checked here to avoid a put.io call per downloaded item each run.
          if (!(await exists(targetFor(file.name)))) enqueue(file.id)
        }
      } catch (err) {
        log.error({ err }, 'Failed to list put.io files')
      }
    },

    idle: () => queue,
  }
}
