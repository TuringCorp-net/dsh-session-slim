/**
 * dsh-session-slim — Host plugin.
 *
 * Wraps `sessionPersistence.open()` and, before a session is read for resume,
 * materializes the *official* current surface on disk: the visible conversation
 * stays, tool traffic / reasoning / replay streams and the already-folded
 * history go away, and the previous log is archived next to it.
 *
 * Nothing here decides what history to keep: DSH's own compaction does that.
 * The plugin only turns "what is visible right now" into the stored log, so the
 * next open is cheap. It runs only when the stored log is above `minBytes` and
 * no live writer owns the session, and it is idempotent.
 *
 * @module @local/dsh-session-slim
 */
import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import { statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { findSessionDir, isSessionLocked } from '../src/slim.mjs'

const execFileAsync = promisify(execFile)

/**
 * The child process has none of the host's profile module routing, so hand it
 * absolute file URLs for every harness package it needs.
 */
const REQUIRED_PACKAGES = {
  DSH_SLIM_CORDIS: '@deepseek-ai/cordis',
  DSH_SLIM_SESSION: '@deepseek-ai/dsh-session',
  DSH_SLIM_PERSISTENCE: '@deepseek-ai/dsh-session-persistence-jsonl',
  DSH_SLIM_FLOCK: '@deepseek-ai/node-addon-system/flock',
}

/**
 * Packages that only DSH 0.3.0+ ships. 0.2.x keeps SessionStore inside
 * dsh-session and needs no SessionData service; the child process falls back
 * to those older APIs when these resolve to nothing.
 */
const OPTIONAL_PACKAGES = {
  DSH_SLIM_SESSIONSTORE: '@deepseek-ai/dsh-session-store',
  DSH_SLIM_SESSIONDATA: '@deepseek-ai/dsh-session-data-persisted',
}

function resolveSpecifier(specifier, bases) {
  try { return import.meta.resolve(specifier) } catch { /* try the binary tree below */ }
  // A profile install may not expose the packages to import.meta.resolve; the
  // running DSH binary always sits next to them, so try its tree as well.
  for (const base of bases) {
    try {
      const url = createRequire(base).resolve(specifier)
      return url.startsWith('file:') ? url : `file://${url}`
    } catch { /* next base */ }
  }
  return undefined
}

function resolution() {
  const env = {}
  const bases = [process.argv[1], new URL(import.meta.url).pathname].filter(Boolean)
  const count = (packages) => {
    let ok = 0
    for (const [key, specifier] of Object.entries(packages)) {
      const url = resolveSpecifier(specifier, bases)
      if (url === undefined) continue
      env[key] = url
      ok++
    }
    return `${ok}/${Object.keys(packages).length}`
  }
  const required = count(REQUIRED_PACKAGES)
  const optional = count(OPTIONAL_PACKAGES)
  env.DSH_SLIM_BASE = process.argv[1] ?? new URL(import.meta.url).pathname
  return { env, required, optional }
}
const CLI = fileURLToPath(new URL('../bin/slim.mjs', import.meta.url))

export const name = 'session-slim'
export const inject = ['sessionPersistence']
export const Config = null

const DEFAULTS = {
  enabled: true,
  /** Skip logs smaller than this; the check itself costs one stat. */
  minBytes: 1 * 1024 * 1024,
  /** Keep this many pre-slim originals per session. */
  keepArchives: 5,
  /** Log every decision; set false to stay quiet. */
  verbose: true,
  /** Hard cap for one migration; the child process is killed past it. */
  timeoutMs: 10 * 60 * 1000,
  /**
   * Migrations allowed to run at once. Each child peaks around 150 MB, so on a
   * small machine opening several big sessions in a row must not start several
   * of them together.
   */
  maxConcurrent: 1,
}

export function apply(ctx, config = {}) {
  const opts = { ...DEFAULTS, ...config }
  if (!opts.enabled) {
    ctx.logger?.info?.('session-slim: disabled by config')
    return
  }
  const { env: resolvedEnv, required: resolvedCount, optional: optionalCount } = resolution()
  const optionalNote = optionalCount === '0/2' ? '' : `, optional=${optionalCount}`
  console.log(`[SESSION-SLIM] mounted (minBytes=${opts.minBytes}, keepArchives=${opts.keepArchives}, resolved=${resolvedCount}${optionalNote})`)
  ctx.logger?.info?.(`session-slim: mounted (minBytes=${opts.minBytes}, keepArchives=${opts.keepArchives})`)
  const service = ctx.sessionPersistence
  if (service === undefined || typeof service.open !== 'function') {
    ctx.logger?.warn?.('session-slim: no sessionPersistence service; plugin inactive')
    return
  }
  if (service.__sessionSlimWrapped === true) return

  const root = opts.root ?? service.root ?? (process.env.DSH_HOME ? path.join(process.env.DSH_HOME, 'sessions') : undefined)
  if (root === undefined) {
    ctx.logger?.warn?.('session-slim: cannot locate the sessions root; plugin inactive')
    return
  }

  const original = service.open
  const busy = new Set()

  // Tiny semaphore: the queue is FIFO and every task releases its slot.
  let active = 0
  const waiting = []
  const acquireSlot = () => new Promise((resolve) => {
    if (active < Math.max(1, opts.maxConcurrent)) { active++; resolve() } else { waiting.push(resolve) }
  })
  const releaseSlot = () => {
    const next = waiting.shift()
    if (next === undefined) active--
    else next()
  }

  async function maybeSlim(sessionId) {
    if (busy.has(sessionId)) return
    const dir = findSessionDir(root, sessionId)
    if (dir === null) return
    let size
    try { size = statSync(path.join(dir, 'session.v4.jsonl.zstd')).size } catch { return }
    if (size < opts.minBytes) return
    if (await isSessionLocked(dir)) {
      if (opts.verbose) ctx.logger?.info?.(`session-slim: "${sessionId}" is owned by a live writer, leaving it alone`)
      return
    }
    busy.add(sessionId)
    const started = Date.now()
    await acquireSlot()
    try {
      // Run the migration in a child process: a second Cordis store inside the
      // live server would be needless risk, and a runaway migration must not
      // take the service down with it.
      const { stdout } = await execFileAsync(process.execPath, [
        CLI, 'slim', dir, '--replace', '--force', '--json',
        '--keep-archives', String(opts.keepArchives),
      ], { timeout: opts.timeoutMs, maxBuffer: 1 << 20, env: { ...process.env, ...resolvedEnv } })
      const result = JSON.parse(stdout.trim().split('\n').pop())
      if (result.skipped) {
        if (opts.verbose) ctx.logger?.info?.(`session-slim: "${sessionId}" skipped (${result.reason})`)
        return
      }
      const line = `session-slim: "${sessionId}" ${(result.beforeBytes / 1048576).toFixed(1)} MB -> ${(result.afterBytes / 1024).toFixed(0)} KB, `
        + `${result.turns} turns, ${result.humanMessages} messages, ${Date.now() - started} ms`
      // console.log, not only ctx.logger: info-level records are filtered out of the service journal.
      console.log(`[SESSION-SLIM] ${line}`)
      ctx.logger?.info?.(line)
    } catch (error) {
      ctx.logger?.warn?.(`session-slim: "${sessionId}" not slimmed: ${String(error?.message ?? error)}`)
    } finally {
      releaseSlot()
      busy.delete(sessionId)
    }
  }

  const wrapped = async function (id, access, options) {
    // Never let slimming break a resume: any failure falls through to the real open.
    try { await maybeSlim(id) } catch (error) {
      ctx.logger?.warn?.(`session-slim: pre-open check failed for "${id}": ${String(error?.message ?? error)}`)
    }
    return original.call(this, id, access, options)
  }
  service.open = wrapped
  Object.defineProperty(service, '__sessionSlimWrapped', { value: true, enumerable: false })

  ctx.effect(() => () => {
    if (service.open === wrapped) delete service.open
    try { delete service.__sessionSlimWrapped } catch { /* frozen */ }
  }, 'session-slim: restore sessionPersistence.open')
}
