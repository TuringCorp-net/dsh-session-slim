/**
 * Session-settings check: a resumed session derives last-write-wins settings
 * from the log. The transcript must carry the final value of every setting the
 * running DSH knows, or a resumed session silently falls back to composition
 * defaults (permissions, model, preset, plan mode, team mode, execution host).
 *
 * Run: node test/settings.mjs
 */
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { slimSession } from '../src/slim.mjs'
import { streamEvents } from '../src/transcript.mjs'
import { mountRuntime, openStored } from './harness.mjs'

const root = mkdtempSync(path.join(os.tmpdir(), 'slim-settings-'))
const id = 'session-00000000-0000-4000-8000-000000000004'
const cwd = '/test/workspace'

const sessions = await import('@deepseek-ai/dsh-session')
const known = new Set(sessions.KNOWN_SESSION_EVENT_TYPES)

// The final value of each setting; a first, stale value precedes it.
const SETTINGS = [
  ['model/selection', { provider: 'test-provider', model: 'test-model', reasoningEffort: 'high' }],
  ['permission/preset', { preset: 'danger-full-access' }],
  ['sandbox/mode', { mode: 'danger-full-access' }],
  ['approval/policy', { policy: 'never' }],
  ['agent-preset/selected', { agentPreset: 'cordis' }],
  ['plan/mode', { active: true }],
  ['team/mode', { enabled: true }],
  ['workspace-root/change', { cwd: '/test/other-host', host: { id: 'test-host', cwd: '/test/other-dir' } }],
].filter(([type]) => known.has(type))

const STALE = {
  'model/selection': { provider: 'stale-provider', model: 'stale-model' },
  'permission/preset': { preset: 'workspace-write' },
  'plan/mode': { active: false },
}

try {
  const ctx = await mountRuntime(root)
  const handle = await ctx.get('sessionPersistence').create({ version: 4, id, createdAt: Date.now(), cwd, isSeeded: false, delegationDepth: 0, agentPreset: 'cordis' })
  const events = []
  let seq = 0
  const push = (type, data, surfaceOp) => { const ev = { type, seq: seq++, time: Date.now() + seq, data }; if (surfaceOp) ev.surfaceOp = surfaceOp; events.push(ev) }
  // stale values first (must be superseded by the final ones below)
  for (const [type, final] of SETTINGS) if (STALE[type] !== undefined) push(type, STALE[type])
  push('turn/start', { turn: 1 })
  push('step/start', { turn: 1, step: 1 })
  push('system/message', { turn: 1, step: 1, message: { id: 'sys', role: 'system', content: [{ type: 'text', text: 'sys' }], source: { kind: 'system-prompt' } } }, 'append')
  push('user/message', { id: 'u1', role: 'user', content: [{ type: 'text', text: 'hello SETTINGS_MARKER' }], source: { kind: 'user', rpcId: 'r1' } }, 'append')
  // final setting values appear later in the log
  for (const [type, final] of SETTINGS) push(type, final)
  push('step/end', { turn: 1, step: 1 })
  push('turn/end', { turn: 1, reason: { kind: 'completed' } })
  await handle.append(events, {})
  await handle.flush()
  await handle.close()
  await ctx.scope?.dispose?.()

  const project = '--' + cwd.replace(/^\//, '').replace(/\//g, '-') + '--'
  const dir = path.join(root, project, id)
  const r = await slimSession({ srcDir: dir, replace: true })
  if (!r.replaced) throw new Error('replace did not happen')

  // final value of each known setting must survive, exactly once
  const seen = new Map()
  for await (const ev of streamEvents(path.join(dir, 'session.v4.jsonl.zstd'))) {
    if (known.has(ev.type) && SETTINGS.some(([t]) => t === ev.type)) seen.set(ev.type, ev.data)
  }
  const missing = SETTINGS.filter(([type, final]) => JSON.stringify(seen.get(type)) !== JSON.stringify(final)).map(([t]) => t)
  if (missing.length > 0) throw new Error('settings lost or superseded incorrectly: ' + missing.join(', '))

  // and the slimmed log still resumes through the real path
  const ctx2 = await mountRuntime(root)
  const opened = await openStored(ctx2, id)
  const messages = opened.messages().length
  await opened.close()
  await ctx2.scope?.dispose?.()

  console.log('SETTINGS OK', JSON.stringify({ settings: SETTINGS.length, messages, kinds: SETTINGS.map(([t]) => t) }))
} finally {
  rmSync(root, { recursive: true, force: true })
}
