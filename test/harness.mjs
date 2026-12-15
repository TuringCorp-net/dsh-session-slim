/**
 * Test helper: the smallest runtime that can create and open sessions, built
 * against whichever DSH packages are linked into node_modules (0.2.x or 0.3.x).
 *
 * 0.3.0 moved SessionStore into @deepseek-ai/dsh-session-store and made
 * sessions.prepare() take a SessionData owned by sessionData.
 */
export async function mountRuntime(root) {
  const { Context } = await import('@deepseek-ai/cordis')
  const ctx = new Context()
  await mountServices(ctx, root)
  return ctx
}

export async function mountServices(ctx, root) {
  const smod = await import('@deepseek-ai/dsh-session')
  let SessionStore = smod.SessionStore
  try {
    const mod = await import('@deepseek-ai/dsh-session-store')
    SessionStore = mod.SessionStore ?? SessionStore
  } catch { /* 0.2.x keeps it in dsh-session */ }
  if (SessionStore === undefined) throw new Error('no SessionStore in these DSH packages')
  await ctx.plugin({ name: 'sessions', apply: SessionStore })
  const pmod = await import('@deepseek-ai/dsh-session-persistence-jsonl')
  await ctx.plugin({ name: 'persistence', apply: c => pmod.apply(c, { root, compression: 'zstd' }) })
  try {
    const dataMod = await import('@deepseek-ai/dsh-session-data-persisted')
    await ctx.plugin({ name: 'sessionData', apply: dataMod.default ?? dataMod.PersistedSessionDataService })
  } catch { /* 0.2.x has no SessionData service */ }
}

/** Open a stored session through the real resume path and derive its messages. */
export async function openStored(ctx, id, access = 'write') {
  if (ctx.sessionData !== undefined) {
    const data = await ctx.sessionData.open(id, { mode: access })
    const session = ctx.sessions.prepare(data, { mode: 'restore' })
    return { header: data.header, events: data.events, messages: () => session.deriveMessages(), close: () => data.close() }
  }
  const handle = await ctx.get('sessionPersistence').open(id, access)
  const cold = await handle.read(0, undefined, {})
  const session = ctx.sessions.prepare(id, {
    seed: cold.events,
    meta: structuredClone(handle.header),
    inheritedEventCount: handle.inheritedEventCount,
    eventState: cold.eventState,
  })
  return { header: handle.header, events: cold.events, messages: () => session.deriveMessages(), close: () => handle.close() }
}
