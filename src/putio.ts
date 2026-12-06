import { createWriteStream } from 'node:fs'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream } from 'node:stream/web'

export class PutioError extends Error {
  override name = 'PutioError'
  /** HTTP status of the failed response, when there was one. */
  readonly status: number | undefined

  constructor(message: string, options?: ErrorOptions & { status?: number }) {
    super(message, options)
    this.status = options?.status
  }
}

/** A put.io error that retrying won't fix (4xx other than timeout/rate limit). */
export const isPermanent = (err: unknown): boolean =>
  err instanceof PutioError &&
  err.status !== undefined &&
  err.status >= 400 &&
  err.status < 500 &&
  err.status !== 408 &&
  err.status !== 429

export interface PutioFile {
  id: number
  name: string
  isFolder: boolean
  /** Size in bytes, if put.io reported one. */
  size: number | undefined
  /** CRC32 checksum of the contents, if put.io reported one. */
  crc32: number | undefined
}

export interface Putio {
  getFile(id: number): Promise<PutioFile>
  /** Every item in a folder (0 = the root), following pagination. */
  listFiles(parentId: number): Promise<PutioFile[]>
  /**
   * Streams a file's contents to `dest`. With an `offset`, resumes a partial
   * `dest` from that byte (or rewrites it if the host ignores the range).
   */
  download(id: number, dest: string, offset?: number): Promise<void>
  deleteFile(id: number): Promise<void>
}

interface PutioOptions {
  baseUrl?: string
  /** Per API call; downloads rely on undici's idle timeout instead. */
  timeoutMs?: number
  /** Aborts every in-flight request (used on shutdown). */
  signal?: AbortSignal
}

const PAGE_SIZE = 1000

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

const field = (value: unknown, key: string): unknown =>
  isRecord(value) ? value[key] : undefined

/** put.io reports CRC32 as a hex string. */
function parseCrc32(value: unknown): number | undefined {
  return typeof value === 'string' && /^[0-9a-f]{1,8}$/i.test(value)
    ? parseInt(value, 16)
    : undefined
}

function toFile(value: unknown): PutioFile {
  if (
    isRecord(value) &&
    typeof value.id === 'number' &&
    typeof value.name === 'string'
  ) {
    return {
      id: value.id,
      name: value.name,
      isFolder: value.file_type === 'FOLDER',
      size:
        typeof value.size === 'number' && value.size >= 0
          ? value.size
          : undefined,
      crc32: parseCrc32(value.crc32),
    }
  }
  throw new PutioError('Unexpected file in put.io response')
}

/** Minimal put.io v2 API client: just the calls the downloader needs. */
export function createPutio(
  token: string,
  {
    baseUrl = 'https://api.put.io/v2',
    timeoutMs = 30_000,
    signal,
  }: PutioOptions = {},
): Putio {
  async function api(
    path: string,
    form?: Record<string, string>,
  ): Promise<unknown> {
    let res: Response
    try {
      res = await fetch(baseUrl + path, {
        method: form ? 'POST' : 'GET',
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/json',
        },
        body: form && new URLSearchParams(form),
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
          : AbortSignal.timeout(timeoutMs),
      })
    } catch (err) {
      throw new PutioError(`put.io request failed: ${path}`, { cause: err })
    }
    if (!res.ok) {
      throw new PutioError(`put.io responded ${String(res.status)}: ${path}`, {
        status: res.status,
      })
    }
    return res.json()
  }

  return {
    async getFile(id) {
      return toFile(field(await api(`/files/${String(id)}`), 'file'))
    },

    async listFiles(parentId) {
      const files: PutioFile[] = []
      let page = await api(
        `/files/list?parent_id=${String(parentId)}&per_page=${String(PAGE_SIZE)}`,
      )
      for (;;) {
        const list = field(page, 'files')
        if (!Array.isArray(list)) {
          throw new PutioError('Unexpected file list in put.io response')
        }
        files.push(...list.map(toFile))
        const cursor = field(page, 'cursor')
        if (typeof cursor !== 'string' || !cursor) return files
        page = await api('/files/list/continue', {
          cursor,
          per_page: String(PAGE_SIZE),
        })
      }
    },

    async download(id, dest, offset = 0) {
      const url = field(await api(`/files/${String(id)}/url`), 'url')
      if (typeof url !== 'string') {
        throw new PutioError('No download URL in put.io response')
      }
      // The URL is pre-signed, so the API token is not sent to the file host.
      // No overall timeout (files are large); undici aborts a stalled body.
      const res = await fetch(url, {
        signal,
        ...(offset > 0 && { headers: { range: `bytes=${String(offset)}-` } }),
      })
      // Append only if the host resumed from exactly where we asked;
      // a plain 200 means it sent the whole file, so start over.
      const resumed =
        offset > 0 &&
        res.status === 206 &&
        (res.headers.get('content-range') ?? '').startsWith(
          `bytes ${String(offset)}-`,
        )
      if (!(res.status === 200 || resumed) || !res.body) {
        throw new PutioError(`Download responded ${String(res.status)}`, {
          status: res.status,
        })
      }
      await pipeline(
        Readable.fromWeb(res.body as ReadableStream),
        createWriteStream(dest, { flags: resumed ? 'a' : 'w' }),
      )
    },

    async deleteFile(id) {
      await api('/files/delete', { file_ids: String(id) })
    },
  }
}
