import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { buildApp, serializeRequest } from '../src/http.ts'
import type { FastifyRequest } from 'fastify'

const TOKEN = 'a'.repeat(32)

function setup(apiToken?: string) {
  const queued: number[] = []
  const app = buildApp((id) => queued.push(id), { apiToken })
  return { app, queued }
}

describe('http', () => {
  it('GET / describes the API', async () => {
    const { app } = setup()
    const res = await app.inject({ url: '/' })
    assert.equal(res.statusCode, 200)
    assert.equal(res.body, 'Put.io downloader API')
  })

  it('GET /healthcheck is open even with a token', async () => {
    const { app } = setup(TOKEN)
    const res = await app.inject({ url: '/healthcheck' })
    assert.equal(res.statusCode, 200)
    assert.deepEqual(res.json(), { ok: true })
  })

  describe('POST /file', () => {
    it('queues a form-encoded put.io callback', async () => {
      const { app, queued } = setup()
      const res = await app.inject({
        method: 'POST',
        url: '/file',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: 'file_id=123&name=Some+Show',
      })
      assert.equal(res.statusCode, 200)
      assert.deepEqual(res.json(), { received: true })
      assert.deepEqual(queued, [123])
    })

    it('accepts JSON', async () => {
      const { app, queued } = setup()
      const res = await app.inject({
        method: 'POST',
        url: '/file',
        payload: { file_id: 7 },
      })
      assert.equal(res.statusCode, 200)
      assert.deepEqual(queued, [7])
    })

    for (const payload of [{}, { file_id: 'abc' }, { file_id: 0 }]) {
      it(`rejects ${JSON.stringify(payload)} with 400`, async () => {
        const { app, queued } = setup()
        const res = await app.inject({ method: 'POST', url: '/file', payload })
        assert.equal(res.statusCode, 400)
        assert.deepEqual(queued, [])
      })
    }

    describe('with API_TOKEN', () => {
      const post = (url: string, headers: Record<string, string> = {}) => {
        const { app, queued } = setup(TOKEN)
        return app
          .inject({ method: 'POST', url, headers, payload: { file_id: 1 } })
          .then((res) => ({ res, queued }))
      }

      it('accepts the token in the query string', async () => {
        const { res, queued } = await post(`/file?token=${TOKEN}`)
        assert.equal(res.statusCode, 200)
        assert.deepEqual(queued, [1])
      })

      it('accepts a Bearer header', async () => {
        const { res } = await post('/file', {
          authorization: `Bearer ${TOKEN}`,
        })
        assert.equal(res.statusCode, 200)
      })

      for (const [label, url, headers] of [
        ['a missing token', '/file', {}],
        ['a wrong query token', '/file?token=nope', {}],
        ['a wrong Bearer token', '/file', { authorization: 'Bearer nope' }],
      ] as const) {
        it(`rejects ${label} with 401`, async () => {
          const { res, queued } = await post(url, headers)
          assert.equal(res.statusCode, 401)
          assert.equal(res.headers['www-authenticate'], 'Bearer')
          assert.deepEqual(queued, [])
        })
      }
    })
  })

  it('redacts the token from logged URLs', () => {
    const req = {
      method: 'POST',
      url: `/file?a=1&token=${TOKEN}&b=2`,
      ip: '127.0.0.1',
    } as FastifyRequest
    assert.equal(serializeRequest(req).url, '/file?a=1&token=[Redacted]&b=2')
  })
})
