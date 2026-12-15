/**
 * Goal-state check: goal/change is an ordered revision chain (create -> edit ->
 * complete ...) that DSH folds sequentially. The transcript must carry the chain
 * in order, and a session whose goal rounds are interleaved with the chain is
 * left unslimmed rather than reordered.
 *
 * Run: node test/goal.mjs
 */
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { slimSession } from '../src/slim.mjs'
import { streamEvents } from '../src/transcript.mjs'
import { mountRuntime, openStored } from './harness.mjs'

const root = mkdtempSync(path.join(os.tmpdir(), 'slim-goal-'))
const cwd = '/test/workspace'
const project = '--' + cwd.replace(/^\//, '').replace(/\//g, '-') + '--'

const goal = (revision, phase) => ({
  id: 'goal-11111111-1111-4111-8111-111111111111',
  revision,
  objective: 'test goal',
  phase,
  maxGoalRounds: 30,
})

async function writeSession(id, events) {
  const ctx = await mountRuntime(root)
  const handle = await ctx.get('sessionPersistence').create({ version: 4, id, createdAt: Date.now(), cwd, isSeeded: false, delegationDepth: 0 })
  const out = []
  let seq = 0
  const push = (type, data, surfaceOp) => { const ev = { type, seq: seq++, time: Date.now() + seq, data }; if (surfaceOp) ev.surfaceOp = surfaceOp; out.push(ev) }
  push('turn/start', { turn: 1 })
  push('step/start', { turn: 1, step: 1 })
  push('user/message', { id: 'u1', role: 'user', content: [{ type: 'text', text: 'hello GOAL_MARKER' }], source: { kind: 'user', rpcId: 'r1' } }, 'append')
  for (const [type, data] of events) push(type, data)
  push('step/end', { turn: 1, step: 1 })
  push('turn/end', { turn: 1, reason: { kind: 'completed' } })
  await handle.append(out, {})
  await handle.flush()
  await handle.close()
  await ctx.scope?.dispose?.()
  return path.join(root, project, id)
}

const t0 = Date.now()
try {
  // 1. plain goal chain: carried in order, resume still validates
  const id1 = 'session-00000000-0000-4000-8000-000000000011'
  const dir1 = await writeSession(id1, [
    ['goal/change', { kind: 'goal/change', version: 1, operation: 'create', goal: goal(1, 'active'), roundsStarted: 0, createdAt: t0, updatedAt: t0 }],
    ['goal/change', { kind: 'goal/change', version: 1, operation: 'complete', goal: goal(2, 'complete'), roundsStarted: 0, createdAt: t0, updatedAt: t0 + 5 }],
  ])
  const r1 = await slimSession({ srcDir: dir1, replace: true })
  if (!r1.replaced) throw new Error('goal session was not slimmed')
  const ops = []
  for await (const ev of streamEvents(path.join(dir1, 'session.v4.jsonl.zstd'))) if (ev.type === 'goal/change') ops.push(ev.data.operation)
  if (ops.join(',') !== 'create,complete') throw new Error('goal chain lost or reordered: ' + ops.join(','))
  const ctx1 = await mountRuntime(root)
  const opened = await openStored(ctx1, id1)
  const messages = opened.messages().length
  await opened.close()
  await ctx1.scope?.dispose?.()

  // 2. goal round message: must be skipped, not reordered
  const id2 = 'session-00000000-0000-4000-8000-000000000012'
  const dir2 = await writeSession(id2, [
    ['goal/change', { kind: 'goal/change', version: 1, operation: 'create', goal: goal(1, 'active'), roundsStarted: 0, createdAt: t0, updatedAt: t0 }],
    ['user/message', { id: 'g1', role: 'user', content: [{ type: 'text', text: 'goal round 1' }], source: { kind: 'goal', goalId: goal(1, 'active').id, revision: 1, round: 1 } }, 'append'],
  ])
  const r2 = await slimSession({ srcDir: dir2, replace: true })
  if (!r2.skipped) throw new Error('goal-round session should have been skipped')

  console.log('GOAL OK', JSON.stringify({ carried: ops.join(','), messages, skipped: r2.reason }))
} finally {
  rmSync(root, { recursive: true, force: true })
}
