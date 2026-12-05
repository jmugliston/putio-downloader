import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { loadConfig } from '../src/config.ts'

const TOKEN = 'a'.repeat(32)

describe('loadConfig', () => {
  it('applies defaults', () => {
    assert.deepEqual(loadConfig({ PUTIO_TOKEN: 'abc' }), {
      putioToken: 'abc',
      downloadDir: './download',
      deleteAfterDownload: false,
      downloadSchedule: undefined,
      apiToken: undefined,
      port: 3000,
      logLevel: 'info',
      warnings: [],
    })
  })

  it('reads every option', () => {
    const config = loadConfig({
      PUTIO_TOKEN: 'abc',
      DOWNLOAD_DIR: '/data',
      DELETE_REMOTE_FILES_AFTER_DOWNLOAD: 'true',
      DOWNLOAD_SCHEDULE: '*/5 * * * *',
      API_TOKEN: TOKEN,
      PORT: '8080',
      LOG_LEVEL: 'debug',
    })
    assert.equal(config.downloadDir, '/data')
    assert.equal(config.deleteAfterDownload, true)
    assert.equal(config.downloadSchedule, '*/5 * * * *')
    assert.equal(config.apiToken, TOKEN)
    assert.equal(config.port, 8080)
    assert.equal(config.logLevel, 'debug')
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
        }),
      (err: Error) => {
        for (const name of [
          'PUTIO_TOKEN',
          'DELETE_REMOTE_FILES_AFTER_DOWNLOAD',
          'DOWNLOAD_SCHEDULE',
          'API_TOKEN',
          'PORT',
          'LOG_LEVEL',
        ]) {
          assert.match(err.message, new RegExp(`- ${name}`))
        }
        return true
      }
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
          /ACCESS_TOKEN has been replaced by PUTIO_TOKEN/
        )
        assert.match(err.message, /DOWNLOAD_SCHEDULE_ENABLED has been replaced/)
        assert.match(err.message, /DOWNLOAD_SCHEDULE_CRON has been replaced/)
        return true
      }
    )
  })

  it('warns that PROCESSING_DIR is no longer used', () => {
    const config = loadConfig({ PUTIO_TOKEN: 'abc', PROCESSING_DIR: '/tmp' })
    assert.equal(config.warnings.length, 1)
    assert.match(config.warnings[0] ?? '', /PROCESSING_DIR/)
  })
})
