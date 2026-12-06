import { createWriteStream } from 'node:fs'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream } from 'node:stream/web'

export class PutioError extends Error {
  override name = 'PutioError'
}

export interface PutioFile {
  id: number
  name: string
  isFolder: boolean
  /** Size in bytes, if put.io reported one. */
  size: number | undefined
}

export interface Putio {
  getFile(id: number): Promise<PutioFile>
  /** Every item in a folder (0 = the root), following pagination. */
  listFiles(parentId: number): Promise<PutioFile[]>
  /** Streams a file's contents to `dest`. */
  download(id: number, dest: string): Promise<void>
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
  }: PutioOptions = {}
): Putio {
  async function api(
    path: string,
    form?: Record<string, string>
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
      throw new PutioError(`put.io responded ${String(res.status)}: ${path}`)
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
        `/files/list?parent_id=${String(parentId)}&per_page=${String(PAGE_SIZE)}`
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

    async download(id, dest) {
      const url = field(await api(`/files/${String(id)}/url`), 'url')
      if (typeof url !== 'string') {
        throw new PutioError('No download URL in put.io response')
      }
      // The URL is pre-signed, so the API token is not sent to the file host.
      // No overall timeout (files are large); undici aborts a stalled body.
      const res = await fetch(url, { signal })
      if (!res.ok || !res.body) {
        throw new PutioError(`Download responded ${String(res.status)}`)
      }
      await pipeline(
        Readable.fromWeb(res.body as ReadableStream),
        createWriteStream(dest)
      )
    },

    async deleteFile(id) {
      await api('/files/delete', { file_ids: String(id) })
    },
  }
}
