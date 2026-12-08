// A plugin for the test host only: it lets scripts/test-dsh.mjs call DSH's own
// API as the page would, and read a chat's log.
import { once } from 'node:events'
import { createServer } from 'node:http'

export const name = 'backup-model-probe'
export const inject = ['typertGateway', 'connection', 'sessions']

export async function apply(ctx, config) {
  const peer = ctx.connection.createPeer({ principal: { kind: 'owner' } })
  ctx.effect(() => () => peer.dispose())
  // DSH unloads a subagent's chat soon after it ends, so remember what it said.
  const subagents = new Map()
  ctx.on('session/event', (session, event) => {
    if (session.header.origin !== 'subagent') return
    if (!subagents.has(session.id)) subagents.set(session.id, { parent: session.header.parentSession, events: [] })
    subagents.get(session.id).events.push(event)
  }, { global: true })
  const server = createServer(async (request, response) => {
    if (request.headers.authorization !== `Bearer ${config.token}`) return response.writeHead(403).end()
    try {
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const { rpc, log, subagentsOf } = JSON.parse(Buffer.concat(chunks).toString())
      const result = subagentsOf !== undefined
        ? [...subagents.values()].filter((chat) => chat.parent === subagentsOf).map((chat) => chat.events)
        : log !== undefined
          ? await ctx.sessions.get(log)?.readEvents()
          : await ctx.typertGateway.invoke({ ...rpc, peer, signal: AbortSignal.timeout(30_000) })
      response.end(JSON.stringify(result ?? null))
    } catch (error) {
      response.writeHead(500).end(JSON.stringify({ error: String(error?.stack ?? error) }))
    }
  })
  server.keepAliveTimeout = 600_000
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  console.log(`backup-model probe: http://127.0.0.1:${server.address().port}`)
  ctx.effect(() => () => new Promise((resolve) => server.close(resolve)))
}
