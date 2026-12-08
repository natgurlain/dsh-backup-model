import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, { LlmAdapter, LlmError, type GenerateOptions, type LlmResolvedModelInfo, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { buildSessionHeader, checkSessionLog, type Session, type SessionEvent, type SessionHeaderMeta, type SessionId } from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import { pluginRecordOf, Session as StoredSession } from '@deepseek-ai/dsh-session-store'
import * as BackupModel from '../src/index.ts'

export type Reply = StreamChunk[] | ((options: GenerateOptions) => AsyncIterable<StreamChunk>)

export const says = (text: string, extra: Partial<Extract<StreamChunk, { type: 'finish' }>> = {}): StreamChunk[] => [
  { type: 'block-start', index: 0, blockType: 'text' },
  { type: 'text-delta', index: 0, text },
  { type: 'block-end', index: 0, block: { type: 'text', text } },
  { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } },
  { type: 'finish', reason: { kind: 'stop' }, ...extra },
]
export const fails = (code: string, message: string, status?: number): StreamChunk[] => [
  { type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } },
  { type: 'finish', reason: { kind: 'error', failure: { code, message, ...(status === undefined ? {} : { status }) } } },
]
export const refused = fails('TRANSPORT', 'Connection error.: connect ECONNREFUSED')
export const loading = fails('SERVER', '503 Loading model', 503)

/** A provider that answers as told; the last reply repeats. */
export class FakeAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  constructor(public replies: Reply[], private readonly info: Partial<LlmResolvedModelInfo> = {}) { super() }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    if (model === 'missing') return Promise.reject(new LlmError('no such model', 'UNKNOWN_MODEL'))
    return Promise.resolve({ provider, id: model, name: model, ...this.info })
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const reply = this.replies.length > 1 ? this.replies.shift()! : this.replies[0]!
    yield* typeof reply === 'function' ? reply(options) : reply
  }
}

const id = (text: string): SessionId => brandString<SessionId>(text)

/** A real DSH session log, outside any store. */
export function chat(name: string, meta: SessionHeaderMeta = {}, events: readonly SessionEvent[] = []): Session {
  const log = checkSessionLog(id(name), buildSessionHeader(id(name), meta), events, undefined, 'snapshot')
  return StoredSession.fromData(new ArraySessionData(log), { mode: 'create' })
}

export const records = async (session: Session, type = BackupModel.SWITCH_RECORD as string): Promise<any[]> =>
  (await session.readEvents()).map(pluginRecordOf).filter((record) => record?.type === type).map((record) => record!.data)

const contexts: Context[] = []
export const cleanUp = async (): Promise<void> => {
  await Promise.all(contexts.splice(0).map((ctx) => ctx.fiber.dispose()))
}

/** The real plugin on DSH's real `llm` service, with two fake providers: `home/m` and `away/b`. */
export async function mount(options: { home: FakeAdapter; away: FakeAdapter; config?: Partial<BackupModel.Config>; sessions?: Session[] }) {
  const ctx = new Context()
  contexts.push(ctx)
  const sessions = new Map((options.sessions ?? [chat('chat-1')]).map((session) => [session.id, session]))
  ctx.provide('sessions' as never)
  ctx.set('sessions' as never, { get: (key: SessionId) => sessions.get(key), flush: () => Promise.resolve(true) } as never)
  await ctx.plugin(LlmRuntime as never)
  ctx.llm.registerAdapter(['home'], options.home)
  ctx.llm.registerAdapter(['away'], options.away)
  await ctx.plugin(BackupModel, BackupModel.Config({
    backups: [{ main: { provider: 'home', model: 'm' }, backup: { provider: 'away', model: 'b' } }],
    patienceSeconds: 0,
    ...options.config,
  }))
  const ask = async (extra: Partial<GenerateOptions> = {}): Promise<{ text: string; finish: any; chunks: StreamChunk[] }> => {
    const chunks: StreamChunk[] = []
    const request = {
      provider: 'home', model: 'm', sessionId: [...sessions.keys()][0]!,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      ...extra,
    } as GenerateOptions
    for await (const chunk of ctx.llm.stream(request)) chunks.push(chunk)
    return {
      chunks,
      text: chunks.map((chunk) => chunk.type === 'text-delta' ? chunk.text : '').join(''),
      finish: (chunks.at(-1) as Extract<StreamChunk, { type: 'finish' }>).reason,
    }
  }
  return { ctx, ask, session: [...sessions.values()][0]! }
}
