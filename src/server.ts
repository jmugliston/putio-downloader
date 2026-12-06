import { Cron } from 'croner'
import { loadConfig, type Config } from './config.ts'
import { createDownloader, prepareDirs } from './downloader.ts'
import { buildApp, serializeRequest } from './http.ts'
import { createPutio } from './putio.ts'

let config: Readonly<Config>
try {
  config = loadConfig(process.env)
} catch (err) {
  console.error((err as Error).message)
  process.exit(1)
}

// Before any directory or file is created, so everything gets these permissions.
if (config.umask !== undefined) process.umask(config.umask)

const shutdownController = new AbortController()

const app = buildApp((fileId) => downloader.enqueue(fileId), {
  apiToken: config.apiToken,
  logger: {
    level: config.logLevel,
    redact: ['req.headers.authorization'],
    serializers: { req: serializeRequest },
  },
})

const downloader = createDownloader(
  createPutio(config.putioToken, { signal: shutdownController.signal }),
  {
    downloadDir: config.downloadDir,
    incompleteDir: config.incompleteDir,
    deleteAfterDownload: config.deleteAfterDownload,
    retries: config.downloadRetries,
    log: app.log,
    signal: shutdownController.signal,
  },
)

if (!config.apiToken)
  app.log.warn('API_TOKEN is not set: the /file callback is unauthenticated')

const syncJob = config.downloadSchedule
  ? new Cron(config.downloadSchedule, { protect: true }, () =>
      downloader.syncRoot(),
    )
  : undefined
if (syncJob)
  app.log.info({ next: syncJob.nextRun() }, 'Download schedule enabled')

async function shutdown(signal: string) {
  app.log.info({ signal }, 'Shutting down')
  syncJob?.stop()
  // Abort the in-flight download (its partial files are removed) and skip the rest.
  shutdownController.abort()
  await app.close()
  await downloader.idle()
  process.exit(0)
}
process.once('SIGTERM', () => void shutdown('SIGTERM'))
process.once('SIGINT', () => void shutdown('SIGINT'))
process.on('unhandledRejection', (err) => {
  app.log.fatal({ err }, 'Unhandled rejection')
  process.exit(1)
})

try {
  await prepareDirs(config.downloadDir, config.incompleteDir)
  app.log.info(
    {
      downloadDir: config.downloadDir,
      incompleteDir: config.incompleteDir,
      umask: config.umask?.toString(8).padStart(3, '0'),
    },
    'Directories ready',
  )
  await app.listen({ host: '0.0.0.0', port: config.port })
  // Queued items aren't kept across restarts, so catch up straight away.
  if (syncJob) {
    app.log.info('Running initial sync')
    void syncJob.trigger()
  }
} catch (err) {
  app.log.fatal({ err }, 'Failed to start server')
  process.exit(1)
}
