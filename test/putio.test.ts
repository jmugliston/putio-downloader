import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, beforeEach, describe, it } from 'node:test'
import { createPutio, isPermanent, PutioError } from '../src/putio.ts'

interface Seen {
  method: string
  url: string
  authorization: string | undefined
  range: string | undefined
  body: string
}

/** A fake put.io: routes are keyed by "METHOD /path?query". */
type Route = (res: ServerResponse) => void
const json =
  (body: unknown, status = 200) =>
  (res: ServerResponse) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }

describe('putio client', () => {
  const seen: Seen[] = []
  const routes = new Map<string, Route>()
  let base = ''

  const server = createServer((req: IncomingMessage, res) => {
    let body = ''
    req.on('data', (chunk: Buffer) => (body += chunk.toString()))
    req.on('end', () => {
      seen.push({
        method: req.method ?? '',
        url: req.url ?? '',
        authorization: req.headers.authorization,
        range: req.headers.range,
        body,
      })
      const route = routes.get(`${req.method ?? ''} ${req.url ?? ''}`)
      if (route) route(res)
      else json({ error: 'not found' }, 404)(res)
    })
  })

  before(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
  })
  after(() => server.close())

  const client = (timeoutMs?: number) =>
    createPutio('secret', { baseUrl: `${base}/v2`, timeoutMs })

  beforeEach(() => {
    seen.length = 0
    routes.clear()
  })

  it('getFile sends the token and maps the file', async () => {
    routes.set(
      'GET /v2/files/5',
      json({ file: { id: 5, name: 'Show', file_type: 'FOLDER' } }),
    )
    assert.deepEqual(await client().getFile(5), {
      id: 5,
      name: 'Show',
      isFolder: true,
      size: undefined,
      crc32: undefined,
    })
    assert.equal(seen[0]?.authorization, 'Bearer secret')
  })

  it('maps the file size', async () => {
    routes.set(
      'GET /v2/files/6',
      json({ file: { id: 6, name: 'a.mkv', file_type: 'VIDEO', size: 1234 } }),
    )
    assert.equal((await client().getFile(6)).size, 1234)
  })

  it('maps the CRC32 checksum from hex, ignoring anything else', async () => {
    routes.set(
      'GET /v2/files/7',
      json({
        file: { id: 7, name: 'a', file_type: 'VIDEO', crc32: '0a1b2c3d' },
      }),
    )
    routes.set(
      'GET /v2/files/8',
      json({ file: { id: 8, name: 'b', file_type: 'VIDEO', crc32: 'nope' } }),
    )
    assert.equal((await client().getFile(7)).crc32, 0x0a1b2c3d)
    assert.equal((await client().getFile(8)).crc32, undefined)
  })

  it('listFiles follows the cursor across pages', async () => {
    routes.set(
      'GET /v2/files/list?parent_id=0&per_page=1000',
      json({
        files: [{ id: 1, name: 'a', file_type: 'VIDEO' }],
        cursor: 'next',
      }),
    )
    routes.set(
      'POST /v2/files/list/continue',
      json({
        files: [{ id: 2, name: 'b', file_type: 'FOLDER' }],
        cursor: null,
      }),
    )
    const files = await client().listFiles(0)
    assert.deepEqual(
      files.map((f) => [f.id, f.isFolder]),
      [
        [1, false],
        [2, true],
      ],
    )
    assert.equal(seen[1]?.body, 'cursor=next&per_page=1000')
  })

  it('download streams the file without sending the token to the file host', async () => {
    routes.set('GET /v2/files/9/url', json({ url: `${base}/dl/9` }))
    routes.set('GET /dl/9', (res) => res.end('file contents'))
    const dest = join(await mkdtemp(join(tmpdir(), 'putio-')), 'out')
    await client().download(9, dest)
    assert.equal(await readFile(dest, 'utf8'), 'file contents')
    assert.equal(seen[1]?.url, '/dl/9')
    assert.equal(seen[1].authorization, undefined)
  })

  describe('download with an offset', () => {
    const partial = async () => {
      const dest = join(await mkdtemp(join(tmpdir(), 'putio-')), 'out')
      await writeFile(dest, 'file ')
      routes.set('GET /v2/files/9/url', json({ url: `${base}/dl/9` }))
      return dest
    }

    it('appends when the host resumes from the offset', async () => {
      const dest = await partial()
      routes.set('GET /dl/9', (res) => {
        res.writeHead(206, { 'content-range': 'bytes 5-12/13' })
        res.end('contents')
      })
      await client().download(9, dest, 5)
      assert.equal(seen[1]?.range, 'bytes=5-')
      assert.equal(await readFile(dest, 'utf8'), 'file contents')
    })

    it('rewrites the file when the host ignores the range', async () => {
      const dest = await partial()
      routes.set('GET /dl/9', (res) => res.end('file contents'))
      await client().download(9, dest, 5)
      assert.equal(await readFile(dest, 'utf8'), 'file contents')
    })

    it('rejects a 206 that starts somewhere else', async () => {
      const dest = await partial()
      routes.set('GET /dl/9', (res) => {
        res.writeHead(206, { 'content-range': 'bytes 0-12/13' })
        res.end('file contents')
      })
      await assert.rejects(client().download(9, dest, 5), PutioError)
    })
  })

  it('deleteFile posts a form body', async () => {
    routes.set('POST /v2/files/delete', json({ status: 'OK' }))
    await client().deleteFile(3)
    assert.equal(seen[0]?.body, 'file_ids=3')
  })

  it('throws PutioError on a non-2xx response', async () => {
    await assert.rejects(client().getFile(404), (err: Error) => {
      assert.ok(err instanceof PutioError)
      assert.match(err.message, /404/)
      assert.equal(err.status, 404)
      assert.ok(isPermanent(err))
      return true
    })
  })

  it('throws PutioError on an unexpected response shape', async () => {
    routes.set('GET /v2/files/1', json({ file: { id: 'nope' } }))
    await assert.rejects(client().getFile(1), PutioError)
  })

  it('treats server errors, timeouts and rate limits as transient', () => {
    for (const status of [500, 503, 408, 429]) {
      assert.equal(isPermanent(new PutioError('x', { status })), false)
    }
    assert.equal(isPermanent(new PutioError('no status')), false)
    assert.equal(isPermanent(new Error('fs')), false)
  })

  it('times out slow API calls', async () => {
    routes.set('GET /v2/files/2', (res) => setTimeout(() => res.end('{}'), 500))
    await assert.rejects(client(50).getFile(2), PutioError)
  })
})
