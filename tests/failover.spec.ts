import { afterEach, describe, expect, it, vi } from 'vitest'
import { setTimeout as sleep } from 'node:timers/promises'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { USAGE_RECORD } from '../src/index.ts'
import { chat, cleanUp, FakeAdapter, fails, loading, mount, records, refused, says } from './support.ts'

afterEach(cleanUp)

describe('switching', () => {
  it('answers with the backup when the server can\'t be reached, and says so in the chat', async () => {
    const home = new FakeAdapter([refused])
    const away = new FakeAdapter([says('from away', { replayState: { response: { private: true } } })])
    const { ask, session } = await mount({ home, away })
    const answer = await ask()
    expect(answer.text).toBe('from away')
    expect(answer.chunks.filter((chunk) => chunk.type === 'usage')).toHaveLength(1)
    expect(answer.chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })
    expect(await records(session)).toEqual([{
      to: 'backup', main: { provider: 'home', model: 'm' }, backup: { provider: 'away', model: 'b' },
      why: 'unreachable', detail: 'Connection error.: connect ECONNREFUSED',
    }])
    expect(await records(session, USAGE_RECORD)).toEqual([{
      provider: 'away', model: 'b', insteadOf: { provider: 'home', model: 'm' }, usage: { inputTokens: 10, outputTokens: 5 },
    }])
    // The chat's id would let a provider attach the chat's log.
    expect(away.requests[0]!.sessionId).toBeUndefined()
  })

  it('does not ask a server known to be down, and returns once a check finds it answering', async () => {
    const home = new FakeAdapter([refused, refused, says('checked'), says('from home')])
    const away = new FakeAdapter([says('from away')])
    const { ask, session } = await mount({ home, away, config: { checkSeconds: 1 } })
    await ask()
    await ask()
    expect(home.requests.filter((request) => request.sessionId !== undefined)).toHaveLength(1)
    await vi.waitFor(() => { expect(home.requests.length).toBe(3) }, 5_000)
    expect(home.requests[2]).toMatchObject({ maxTokens: 1, purpose: 'backup-model-check' })
    await sleep(20)
    expect((await ask()).text).toBe('from home')
    expect((await records(session)).map((record) => record.to)).toEqual(['backup', 'main'])
    await ask()
    expect(await records(session)).toHaveLength(2)
  })

  it('remembers after a restart that the chat was last told about the backup', async () => {
    const first = chat('chat-1')
    await (await mount({ home: new FakeAdapter([refused]), away: new FakeAdapter([says('from away')]), sessions: [first] })).ask()
    const reopened = chat('chat-1', {}, await first.readEvents())
    await (await mount({ home: new FakeAdapter([says('from home')]), away: new FakeAdapter([says('from away')]), sessions: [reopened] })).ask()
    expect((await records(reopened)).map((record) => record.to)).toEqual(['backup', 'main'])
  })

  it('tells the user\'s chat about a subagent too', async () => {
    const parent = chat('parent')
    const child = chat('child', { origin: 'subagent', parentSession: parent.id, delegationDepth: 1 })
    const { ask } = await mount({ home: new FakeAdapter([refused]), away: new FakeAdapter([says('from away')]), sessions: [child, parent] })
    await ask()
    expect(await records(child)).toHaveLength(1)
    expect(await records(parent)).toMatchObject([{ to: 'backup', subagent: true }])
  })

  it('an entry without a model covers the whole provider, and an exact one wins', async () => {
    const away = new FakeAdapter([says('from away')])
    const { ask } = await mount({
      home: new FakeAdapter([refused]), away,
      config: { backups: [{ main: { provider: 'home' }, backup: { provider: 'away', model: 'any' } }, { main: { provider: 'home', model: 'm' }, backup: { provider: 'away', model: 'exact' } }] },
    })
    await ask()
    await ask({ model: 'other' })
    expect(away.requests.map((request) => request.model)).toEqual(['exact', 'any'])
  })
})

describe('patience', () => {
  it('gives a connection error one more try', async () => {
    const home = new FakeAdapter([refused, says('from home')])
    const away = new FakeAdapter([says('from away')])
    const { ask, session } = await mount({ home, away, config: { patienceSeconds: 5 } })
    expect((await ask()).text).toBe('from home')
    expect(away.requests).toHaveLength(0)
    expect(await records(session)).toHaveLength(0)
  })

  it('waits for a loading model, then switches', async () => {
    const home = new FakeAdapter([loading])
    const away = new FakeAdapter([says('from away')])
    const { ask, session } = await mount({ home, away, config: { patienceSeconds: 2 } })
    const startedAt = Date.now()
    expect((await ask()).text).toBe('from away')
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1_900)
    expect(home.requests.length).toBeGreaterThanOrEqual(3)
    expect(await records(session)).toMatchObject([{ why: 'unavailable', detail: '503 Loading model' }])
  })

  it('stops waiting when the user cancels, without asking the backup', async () => {
    const away = new FakeAdapter([says('from away')])
    const { ask } = await mount({ home: new FakeAdapter([loading]), away, config: { patienceSeconds: 60 } })
    const controller = new AbortController()
    setTimeout(() => { controller.abort() }, 100)
    expect((await ask({ signal: controller.signal })).finish.kind).toBe('aborted')
    expect(away.requests).toHaveLength(0)
  })
})

describe('never switches', () => {
  it.each([
    ['a bad key', fails('AUTH', '401 bad key', 401)],
    ['an invalid request', fails('INVALID_REQUEST', '400 bad request', 400)],
    ['a context that is too long', fails('CONTEXT_WINDOW_EXCEEDED', 'maximum context length', 400)],
    ['a refusal', fails('CONTENT_REFUSED', 'no')],
  ])('for %s', async (_name, reply) => {
    const away = new FakeAdapter([says('from away')])
    const { ask, session } = await mount({ home: new FakeAdapter([reply]), away })
    const answer = await ask()
    expect(answer.chunks).toEqual(reply)
    expect(away.requests).toHaveLength(0)
    expect(await records(session)).toHaveLength(0)
  })

  it('after output has started', async () => {
    const cut: StreamChunk[] = [...says('half').slice(0, 2), ...refused]
    const away = new FakeAdapter([says('from away')])
    const { ask } = await mount({ home: new FakeAdapter([cut]), away })
    const answer = await ask()
    expect(answer.text).toBe('half')
    expect(answer.finish).toMatchObject({ kind: 'error', failure: { code: 'TRANSPORT' } })
    expect(away.requests).toHaveLength(0)
  })

  it('when the request was cancelled', async () => {
    const away = new FakeAdapter([says('from away')])
    const cancelled: StreamChunk[] = [{ type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'fetch failed' } } }]
    const { ask } = await mount({ home: new FakeAdapter([cancelled]), away })
    expect((await ask()).finish.kind).toBe('aborted')
    expect(away.requests).toHaveLength(0)
  })

  it('for background requests, requests without a chat, other models, or without configuration', async () => {
    const away = new FakeAdapter([says('from away')])
    const { ask } = await mount({ home: new FakeAdapter([refused]), away })
    expect((await ask({ purpose: 'session-title' as never })).chunks).toEqual(refused)
    expect((await ask({ purpose: 'dreaming' as never })).chunks).toEqual(refused)
    expect((await ask({ sessionId: undefined as never })).chunks).toEqual(refused)
    expect((await ask({ model: 'other' })).chunks).toEqual(refused)
    const off = await mount({ home: new FakeAdapter([refused]), away, config: { backups: [] } })
    expect((await off.ask()).chunks).toEqual(refused)
    expect(away.requests).toHaveLength(0)
  })
})

describe('when the backup can\'t help', () => {
  it('keeps the main model\'s error and says why', async () => {
    const away = new FakeAdapter([says('from away')], { context: { contextWindow: 2_000 } })
    const { ask, session } = await mount({ home: new FakeAdapter([refused]), away })
    const long = { messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'word '.repeat(20_000) }] }] }
    const answer = await ask(long)
    expect(answer.finish.failure.code).toBe('TRANSPORT')
    expect(answer.finish.failure.message).toMatch(/ECONNREFUSED \(The backup model away\/b did not answer instead: this conversation is too long for it/)
    expect(away.requests).toHaveLength(0)
    expect(await records(session)).toHaveLength(0)
  })

  it('never passes on a backup failure that would make DSH shorten the chat', async () => {
    const overflow = fails('CONTEXT_WINDOW_EXCEEDED', 'too long', 400)
    const early = await mount({ home: new FakeAdapter([refused]), away: new FakeAdapter([overflow]) })
    expect((await early.ask()).finish.failure).toMatchObject({ code: 'TRANSPORT', message: expect.stringContaining('it failed too: too long') })
    const late = await mount({ home: new FakeAdapter([refused]), away: new FakeAdapter([[...says('half').slice(0, 2), ...overflow]]) })
    expect((await late.ask()).finish.failure).toEqual({ code: 'UNKNOWN', status: 400, message: 'Backup model away/b: too long' })
  })

  it('asks the main model again once the backup has failed', async () => {
    const home = new FakeAdapter([refused, says('from home')])
    const away = new FakeAdapter([says('from away'), fails('AUTH', '401', 401)])
    const { ask } = await mount({ home, away })
    expect((await ask()).text).toBe('from away')
    expect((await ask()).text).toBe('from home')
  })

  it('names a backup that is not set up', async () => {
    const { ask } = await mount({
      home: new FakeAdapter([refused]), away: new FakeAdapter([says('')]),
      config: { backups: [{ main: { provider: 'home' }, backup: { provider: 'nowhere', model: 'x' } }] },
    })
    expect((await ask()).finish.failure.message).toContain('no adapter registered for provider "nowhere"')
  })
})
