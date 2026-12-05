import { Cron } from 'croner'

export interface Config {
  putioToken: string
  downloadDir: string
  deleteAfterDownload: boolean
  /** Cron expression for polling put.io, or undefined to rely on callbacks only. */
  downloadSchedule: string | undefined
  /** Token required on the callback route, or undefined to leave it open. */
  apiToken: string | undefined
  port: number
  logLevel: string
  /** Non-fatal problems to log once the logger exists. */
  warnings: string[]
}

const LOG_LEVELS = [
  'fatal',
  'error',
  'warn',
  'info',
  'debug',
  'trace',
  'silent',
]

/** Variables from v2 that now have a different name: the old one is an error, not ignored. */
const RENAMED: Record<string, string> = {
  ACCESS_TOKEN: 'PUTIO_TOKEN',
  DOWNLOAD_SCHEDULE_ENABLED: 'DOWNLOAD_SCHEDULE (unset to disable)',
  DOWNLOAD_SCHEDULE_CRON: 'DOWNLOAD_SCHEDULE',
}

/** Parses and validates the environment, throwing one error that lists every problem. */
export function loadConfig(
  env: Record<string, string | undefined>
): Readonly<Config> {
  const errors: string[] = []
  const warnings: string[] = []
  const read = (name: string, fallback = '') => env[name]?.trim() || fallback

  for (const [old, current] of Object.entries(RENAMED)) {
    if (read(old)) errors.push(`${old} has been replaced by ${current}`)
  }
  if (read('PROCESSING_DIR')) {
    warnings.push(
      'PROCESSING_DIR is no longer used: downloads are staged in DOWNLOAD_DIR/.incomplete'
    )
  }

  const putioToken = read('PUTIO_TOKEN')
  if (!putioToken) errors.push('PUTIO_TOKEN is required')

  const downloadDir = read('DOWNLOAD_DIR', './download')

  const deleteAfter = read('DELETE_REMOTE_FILES_AFTER_DOWNLOAD', 'false')
  if (deleteAfter !== 'true' && deleteAfter !== 'false') {
    errors.push('DELETE_REMOTE_FILES_AFTER_DOWNLOAD must be "true" or "false"')
  }

  const downloadSchedule = read('DOWNLOAD_SCHEDULE') || undefined
  if (downloadSchedule) {
    try {
      new Cron(downloadSchedule).stop()
    } catch {
      errors.push(
        `DOWNLOAD_SCHEDULE is not a valid cron expression: "${downloadSchedule}"`
      )
    }
  }

  const apiToken = read('API_TOKEN') || undefined
  if (apiToken !== undefined && apiToken.length < 32) {
    errors.push(
      'API_TOKEN must be at least 32 characters (try: openssl rand -hex 32)'
    )
  }

  const port = Number(read('PORT', '3000'))
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    errors.push('PORT must be 1-65535')

  const logLevel = read('LOG_LEVEL', 'info')
  if (!LOG_LEVELS.includes(logLevel))
    errors.push(`LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')}`)

  if (errors.length)
    throw new Error(`Invalid configuration:\n  - ${errors.join('\n  - ')}`)

  return Object.freeze({
    putioToken,
    downloadDir,
    deleteAfterDownload: deleteAfter === 'true',
    downloadSchedule,
    apiToken,
    port,
    logLevel,
    warnings,
  })
}
