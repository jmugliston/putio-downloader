import { createHash, timingSafeEqual } from 'node:crypto'
import { STATUS_CODES } from 'node:http'
import Fastify, {
  type FastifyReply,
  type FastifyRequest,
  type FastifyServerOptions,
} from 'fastify'

interface AppOptions {
  apiToken?: string | undefined
  logger?: FastifyServerOptions['logger']
}

const sha256 = (value: string) => createHash('sha256').update(value).digest()

const sendError = (reply: FastifyReply, statusCode: number, message: string) =>
  reply
    .code(statusCode)
    .send({ statusCode, error: STATUS_CODES[statusCode], message })

/** Request log serializer that keeps the callback token out of the logs. */
export const serializeRequest = (req: FastifyRequest) => ({
  method: req.method,
  url: req.url.replace(/([?&]token=)[^&]*/i, '$1[Redacted]'),
  remoteAddress: req.ip,
})

/** The token from `?token=` (put.io callbacks can't set headers) or a Bearer header. */
function presentedToken(req: FastifyRequest): string | undefined {
  const query = req.query as { token?: unknown }
  if (typeof query.token === 'string') return query.token
  const [scheme, token] = (req.headers.authorization ?? '').split(' ')
  return scheme?.toLowerCase() === 'bearer' ? token : undefined
}

export function buildApp(
  enqueue: (fileId: number) => void,
  { apiToken, logger = false }: AppOptions = {}
) {
  const app = Fastify({ logger })

  // put.io sends callbacks form-encoded; parsed here rather than with a plugin.
  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string' },
    (_req, body, done) => {
      done(null, Object.fromEntries(new URLSearchParams(body as string)))
    }
  )

  app.get('/', () => 'Put.io downloader API')

  // Liveness only: deliberately does not contact put.io.
  app.get('/healthcheck', { logLevel: 'silent' }, () => ({ ok: true }))

  // put.io callback, protected by the API token when one is configured.
  void app.register((callback, _opts, done) => {
    if (apiToken) {
      const expected = sha256(apiToken)
      callback.addHook('onRequest', (req, reply, next) => {
        const token = presentedToken(req)
        if (token && timingSafeEqual(sha256(token), expected)) {
          next()
          return
        }
        void sendError(
          reply.header('www-authenticate', 'Bearer'),
          401,
          'Invalid or missing API token'
        )
      })
    }

    callback.post<{ Body: { file_id: number } }>(
      '/file',
      {
        schema: {
          body: {
            type: 'object',
            required: ['file_id'],
            properties: { file_id: { type: 'integer', minimum: 1 } },
          },
        },
      },
      (req) => {
        enqueue(req.body.file_id)
        return { received: true }
      }
    )
    done()
  })

  return app
}
