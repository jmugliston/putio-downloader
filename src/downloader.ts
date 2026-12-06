import { createReadStream } from 'node:fs'
import { access, mkdir, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { crc32 } from 'node:zlib'
import type { FastifyBaseLogger } from 'fastify'
import { isPermanent, type Putio, type PutioFile } from './putio.ts'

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
  /** Extra attempts after a failed download; partial files are resumed. */
  retries: number
  /** Wait before retry number `attempt` (0-based): 30s, 2m, 8m, ... by default. */
  retryDelayMs?: (attempt: number) => number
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

const hex = (crc: number) => crc.toString(16).padStart(8, '0')

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  )

/** Size of a file, or undefined if it doesn't exist. */
const sizeOf = (path: string) =>
  stat(path).then(
    (s) => s.size,
    () => undefined,
  )

/** CRC32 of a file's contents, read in chunks (covers resumed files too). */
async function crc32Of(path: string): Promise<number> {
  let crc = 0
  for await (const chunk of createReadStream(path)) {
    crc = crc32(chunk as Buffer, crc)
  }
  return crc
}

const defaultRetryDelay = (attempt: number) => 30_000 * 4 ** attempt

/**
 * Creates both directories and checks they share a filesystem, so moving a
 * finished item is a single atomic rename (no partial files ever visible).
 */
export async function prepareDirs(
  downloadDir: string,
  incompleteDir: string,
): Promise<void> {
  await mkdir(downloadDir, { recursive: true })
  await mkdir(incompleteDir, { recursive: true })
  const [download, incomplete] = await Promise.all([
    stat(downloadDir),
    stat(incompleteDir),
  ])
  if (download.dev !== incomplete.dev) {
    throw new Error(
      `${incompleteDir} and ${downloadDir} must be on the same filesystem (in Docker, mount one parent directory)`,
    )
  }
}

export function createDownloader(
  putio: Putio,
  {
    downloadDir,
    incompleteDir,
    deleteAfterDownload,
    retries,
    retryDelayMs = defaultRetryDelay,
    log,
    signal,
  }: DownloaderOptions,
): Downloader {
  const pending = new Set<number>()
  let queue = Promise.resolve()
  /** Where an item ends up; existing items count as downloaded. */
  const targetFor = (name: string) => join(downloadDir, safeName(name))

  /** Downloads into `dest`, resuming whatever an earlier attempt left there. */
  async function fetchItem(file: PutioFile, dest: string): Promise<void> {
    if (file.isFolder) {
      await mkdir(dest, { recursive: true })
      for (const child of await putio.listFiles(file.id)) {
        await fetchItem(child, join(dest, safeName(child.name)))
      }
      return
    }

    const expected = file.size
    const existing = await sizeOf(dest)
    if (existing !== undefined && existing === expected) return
    let have = existing ?? 0
    // Without a known size (or with too much data) a partial can't be trusted.
    if (expected === undefined || have > expected) {
      await rm(dest, { force: true })
      have = 0
    }
    if (have > 0) log.debug({ fileId: file.id, offset: have }, 'Resuming')
    await putio.download(file.id, dest, have)

    // Guards against a truncated or corrupted file reaching the download dir.
    // A bad file is removed, so the next attempt starts it from scratch.
    const got = (await sizeOf(dest)) ?? 0
    if (expected !== undefined && got !== expected) {
      await rm(dest, { force: true })
      throw new Error(
        `Size mismatch for ${file.name}: expected ${String(expected)} bytes, got ${String(got)}`,
      )
    }
    if (file.crc32 !== undefined) {
      const actual = await crc32Of(dest)
      if (actual !== file.crc32) {
        await rm(dest, { force: true })
        throw new Error(
          `Checksum mismatch for ${file.name}: expected CRC32 ${hex(file.crc32)}, got ${hex(actual)}`,
        )
      }
    }
  }

  /** Runs `task`, retrying transient failures with backoff. */
  async function withRetries<T>(
    task: () => Promise<T>,
    itemLog: FastifyBaseLogger,
  ): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await task()
      } catch (err) {
        if (signal?.aborted || isPermanent(err) || attempt >= retries) throw err
        const retryIn = retryDelayMs(attempt)
        itemLog.warn(
          { err, attempt: attempt + 1, retryIn },
          'Download failed, retrying',
        )
        // Shutdown aborts the wait.
        await sleep(retryIn, undefined, signal && { signal })
      }
    }
  }

  async function processItem(id: number) {
    if (signal?.aborted) return
    const file = await withRetries(
      () => putio.getFile(id),
      log.child({ fileId: id }),
    )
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
      // Staging is kept between attempts, so a retry resumes where it stopped.
      await withRetries(() => fetchItem(file, staging), itemLog)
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
