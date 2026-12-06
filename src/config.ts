import { isAbsolute, join, relative, resolve } from 'node:path'
import { Cron } from 'croner'

export interface Config {
  putioToken: string
  downloadDir: string
  /** Where items are staged until complete; on the same filesystem as downloadDir. */
  incompleteDir: string
  deleteAfterDownload: boolean
  /** Extra attempts after a failed download (0 = no retries). */
  downloadRetries: number
  /** Cron expression for polling put.io, or undefined to rely on callbacks only. */
  downloadSchedule: string | undefined
  /** Token required on the callback route, or undefined to leave it open. */
  apiToken: string | undefined
  port: number
  logLevel: string
  /** File creation mask applied at startup, or undefined to keep the process default. */
  umask: number | undefined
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
  PROCESSING_DIR: 'INCOMPLETE_DIR (on the same filesystem as DOWNLOAD_DIR)',
}

/** Parses and validates the environment, throwing one error that lists every problem. */
export function loadConfig(
  env: Record<string, string | undefined>,
): Readonly<Config> {
  const errors: string[] = []
  const read = (name: string, fallback = '') => env[name]?.trim() || fallback

  for (const [old, current] of Object.entries(RENAMED)) {
    if (read(old)) errors.push(`${old} has been replaced by ${current}`)
  }

  const putioToken = read('PUTIO_TOKEN')
  if (!putioToken) errors.push('PUTIO_TOKEN is required')

  const downloadDir = read('DOWNLOAD_DIR', './download')
  const incompleteDir = read('INCOMPLETE_DIR', join(downloadDir, '.incomplete'))
  // The download dir must not be the staging dir or inside it.
  const rel = relative(resolve(incompleteDir), resolve(downloadDir))
  if (!rel.startsWith('..') && !isAbsolute(rel)) {
    errors.push('INCOMPLETE_DIR must not be DOWNLOAD_DIR or contain it')
  }

  const deleteAfter = read('DELETE_REMOTE_FILES_AFTER_DOWNLOAD', 'false')
  if (deleteAfter !== 'true' && deleteAfter !== 'false') {
    errors.push('DELETE_REMOTE_FILES_AFTER_DOWNLOAD must be "true" or "false"')
  }

  const downloadRetries = Number(read('DOWNLOAD_RETRIES', '3'))
  if (
    !Number.isInteger(downloadRetries) ||
    downloadRetries < 0 ||
    downloadRetries > 10
  )
    errors.push('DOWNLOAD_RETRIES must be a whole number from 0 to 10')

  const downloadSchedule = read('DOWNLOAD_SCHEDULE') || undefined
  if (downloadSchedule) {
    try {
      new Cron(downloadSchedule).stop()
    } catch {
      errors.push(
        `DOWNLOAD_SCHEDULE is not a valid cron expression: "${downloadSchedule}"`,
      )
    }
  }

  const apiToken = read('API_TOKEN') || undefined
  if (apiToken !== undefined && apiToken.length < 32) {
    errors.push(
      'API_TOKEN must be at least 32 characters (try: openssl rand -hex 32)',
    )
  }

  const port = Number(read('PORT', '3000'))
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    errors.push('PORT must be 1-65535')

  const logLevel = read('LOG_LEVEL', 'info')
  if (!LOG_LEVELS.includes(logLevel))
    errors.push(`LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')}`)

  const umaskValue = read('UMASK') || undefined
  if (umaskValue !== undefined && !/^[0-7]{3,4}$/.test(umaskValue))
    errors.push('UMASK must be an octal value such as 002 or 022')

  if (errors.length)
    throw new Error(`Invalid configuration:\n  - ${errors.join('\n  - ')}`)

  return Object.freeze({
    putioToken,
    downloadDir,
    incompleteDir,
    deleteAfterDownload: deleteAfter === 'true',
    downloadRetries,
    downloadSchedule,
    apiToken,
    port,
    logLevel,
    umask: umaskValue === undefined ? undefined : parseInt(umaskValue, 8),
  })
}
