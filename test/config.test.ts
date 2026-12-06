import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { loadConfig } from '../src/config.ts'

const TOKEN = 'a'.repeat(32)

describe('loadConfig', () => {
  it('applies defaults', () => {
    assert.deepEqual(loadConfig({ PUTIO_TOKEN: 'abc' }), {
      putioToken: 'abc',
      downloadDir: './download',
      incompleteDir: 'download/.incomplete',
      deleteAfterDownload: false,
      downloadRetries: 3,
      downloadSchedule: undefined,
      apiToken: undefined,
      port: 3000,
      logLevel: 'info',
      umask: undefined,
    })
  })

  it('reads every option', () => {
    const config = loadConfig({
      PUTIO_TOKEN: 'abc',
      DOWNLOAD_DIR: '/data/download',
      INCOMPLETE_DIR: '/data/incomplete',
      DELETE_REMOTE_FILES_AFTER_DOWNLOAD: 'true',
      DOWNLOAD_SCHEDULE: '*/5 * * * *',
      API_TOKEN: TOKEN,
      PORT: '8080',
      LOG_LEVEL: 'debug',
      DOWNLOAD_RETRIES: '0',
      UMASK: '002',
    })
    assert.equal(config.downloadDir, '/data/download')
    assert.equal(config.incompleteDir, '/data/incomplete')
    assert.equal(config.deleteAfterDownload, true)
    assert.equal(config.downloadSchedule, '*/5 * * * *')
    assert.equal(config.apiToken, TOKEN)
    assert.equal(config.port, 8080)
    assert.equal(config.logLevel, 'debug')
    assert.equal(config.downloadRetries, 0)
    assert.equal(config.umask, 0o002)
  })

  it('accepts a four-digit UMASK', () => {
    assert.equal(loadConfig({ PUTIO_TOKEN: 'abc', UMASK: '0027' }).umask, 0o027)
  })

  it('returns a frozen object', () => {
    assert.ok(Object.isFrozen(loadConfig({ PUTIO_TOKEN: 'abc' })))
  })

  it('reports every problem at once', () => {
    assert.throws(
      () =>
        loadConfig({
          DELETE_REMOTE_FILES_AFTER_DOWNLOAD: 'yes',
          DOWNLOAD_SCHEDULE: 'not a cron',
          API_TOKEN: 'short',
          PORT: '0',
          LOG_LEVEL: 'loud',
          DOWNLOAD_RETRIES: '1.5',
          UMASK: '999',
        }),
      (err: Error) => {
        for (const name of [
          'PUTIO_TOKEN',
          'DELETE_REMOTE_FILES_AFTER_DOWNLOAD',
          'DOWNLOAD_SCHEDULE',
          'API_TOKEN',
          'PORT',
          'LOG_LEVEL',
          'DOWNLOAD_RETRIES',
          'UMASK',
        ]) {
          assert.match(err.message, new RegExp(`- ${name}`))
        }
        return true
      },
    )
  })

  it('rejects renamed v2 variables with a hint', () => {
    assert.throws(
      () =>
        loadConfig({
          ACCESS_TOKEN: 'abc',
          DOWNLOAD_SCHEDULE_ENABLED: 'true',
          DOWNLOAD_SCHEDULE_CRON: '0 6 * * *',
        }),
      (err: Error) => {
        assert.match(
          err.message,
          /ACCESS_TOKEN has been replaced by PUTIO_TOKEN/,
        )
        assert.match(err.message, /DOWNLOAD_SCHEDULE_ENABLED has been replaced/)
        assert.match(err.message, /DOWNLOAD_SCHEDULE_CRON has been replaced/)
        return true
      },
    )
  })

  for (const [label, incompleteDir] of [
    ['is DOWNLOAD_DIR', '/data/download'],
    ['contains DOWNLOAD_DIR', '/data'],
  ] as const) {
    it(`rejects an INCOMPLETE_DIR that ${label}`, () => {
      assert.throws(
        () =>
          loadConfig({
            PUTIO_TOKEN: 'abc',
            DOWNLOAD_DIR: '/data/download',
            INCOMPLETE_DIR: incompleteDir,
          }),
        /INCOMPLETE_DIR must not be DOWNLOAD_DIR or contain it/,
      )
    })
  }

  it('points PROCESSING_DIR users at INCOMPLETE_DIR', () => {
    assert.throws(
      () => loadConfig({ PUTIO_TOKEN: 'abc', PROCESSING_DIR: '/tmp' }),
      /PROCESSING_DIR has been replaced by INCOMPLETE_DIR/,
    )
  })
})
