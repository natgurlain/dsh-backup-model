/**
 * The switch itself, around one model request.
 *
 * It sits on DSH's `llm/stream`, which wraps every model request, and not on
 * `agent/request-error`. A step keeps the model it started with, so a retry
 * from there would go to the same dead server; and choosing another model for
 * the chat would be written to its log, stay chosen after the outage, and make
 * DSH shorten the conversation to the other model's size. Here only the one
 * request goes elsewhere: the chat's log and model choice never change.
 *
 * dsh-llm-retry stays in charge of retries. It sees one request that either
 * was answered (by whichever model) or failed with the main model's own error.
 *
 * @module @natgurlain/dsh-backup-model/failover
 */

import { setTimeout as delay } from 'node:timers/promises'
import { isAgentLoopRequest, type GenerateOptions, type LlmFailure, type LlmRuntime, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Session, SessionStore } from '@deepseek-ai/dsh-session'
import { outageOf, type Outage } from './classify.ts'
import { DoesNotFit, estimateTokens, fit } from './fit.ts'
import { Health, type Down } from './health.ts'
import { label, type Notices, type Route } from './notices.ts'

export interface Backup {
  main: { provider: string; model?: string }
  backup: Route & { reasoningEffort?: string }
}

export interface Settings {
  backups: readonly Backup[]
  patienceSeconds: number
  checkSeconds: number
  neverFor: readonly string[]
}

export interface Parts {
  llm: Pick<LlmRuntime, 'stream' | 'prepareCall' | 'resolveModelInfo'>
  sessions: Pick<SessionStore, 'get' | 'flush'>
  notices: Pick<Notices, 'backupAnswers' | 'mainAnswers' | 'usage'>
  log: { info(text: string): void; warn(text: string): void }
  /** DSH's own measure of a chat's size, when it is there. */
  measure?: (session: Session) => number | undefined
}

type Stream = AsyncIterable<StreamChunk>
type Finish = Extract<StreamChunk, { type: 'finish' }>

/** A main request that failed before any output, for a reason that allows the backup. */
interface Missed extends Down {
  /** What to pass on if the backup can't help. */
  chunks: StreamChunk[]
}

/** Reading a connection error once may be a hiccup; wait this long and ask again before sending the chat elsewhere. */
const SECOND_TRY_MS = 1_000
/** A failed connection that already took this long needs no second try. */
const SLOW_FAILURE_MS = 3_000
const CHECK_TIMEOUT_MS = 120_000
const CHECK_PURPOSE = 'backup-model-check'

declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap {
    'backup-model-check': true
  }
}

/** DSH acts on these codes by shortening the chat or dropping its images. The backup's limits are no reason for that. */
const ACTED_ON = new Set(['CONTEXT_WINDOW_EXCEEDED', 'IMAGE_OFFLOAD_REQUIRED'])

const textOf = (error: unknown): string => error instanceof Error ? error.message : String(error)
const stopped = (): Finish => ({ type: 'finish', reason: { kind: 'aborted', failure: { message: 'cancelled', code: 'ABORTED' } } })

export class Failover {
  readonly #health = new Map<string, Health>()
  /** Requests made here: they must not be switched again. */
  readonly #own = new WeakMap<GenerateOptions, number>()

  constructor(private readonly settings: Settings, private readonly parts: Parts) {}

  dispose(): void {
    for (const health of this.#health.values()) health.dispose()
  }

  /** The backup configured for a model: an entry naming the model wins over one for its whole provider. */
  backupFor(route: Route): Backup | undefined {
    const { backups } = this.settings
    return backups.find(({ main }) => main.provider === route.provider && main.model === route.model)
      ?? backups.find(({ main, backup }) => main.provider === route.provider && main.model === undefined && label(backup) !== label(route))
  }

  /** Listener for `llm/stream`. Requests without a backup pass through untouched. */
  handle(options: GenerateOptions, next: () => Stream): Stream {
    const passes = this.#own.get(options) ?? 0
    if (passes > 0) {
      this.#own.set(options, passes - 1)
      return next()
    }
    const entry = this.backupFor(options)
    if (entry === undefined) return next()
    if (options.purpose !== undefined && this.settings.neverFor.includes(options.purpose)) return next()
    // Without a chat nobody would see who answered, so such requests keep to the main model.
    const session = options.sessionId === undefined ? undefined : this.parts.sessions.get(options.sessionId as Session['id'])
    if (session === undefined) return next()
    return this.#run(options, next, entry, session)
  }

  async * #run(options: GenerateOptions, next: () => Stream, entry: Backup, session: Session): AsyncGenerator<StreamChunk> {
    const main = { provider: options.provider, model: options.model }
    const health = this.#healthOf(main)
    const { signal } = options

    // Known to be down: do not wait for it. If the backup can't help, the main model gets a try after all.
    let problem: string | undefined
    if (health.down !== undefined) {
      problem = yield* this.#askBackup(options, entry, session, health.down)
      if (problem === undefined) return
    }

    const startedAt = Date.now()
    for (let attempt = 0; ; attempt++) {
      const triedAt = Date.now()
      const missed = yield* this.#askMain(attempt === 0 ? next() : this.#again(options), main, health, session)
      if (missed === undefined) return
      if (signal?.aborted === true) return yield stopped()

      if (problem === undefined) {
        const wait = health.patient ? this.#patience(missed.why, attempt, startedAt, triedAt) : undefined
        if (wait !== undefined) {
          try {
            await delay(wait, undefined, signal === undefined ? {} : { signal })
          } catch {
            return yield stopped()
          }
          continue
        }
        if (health.down === undefined) this.parts.log.warn(`backup-model: ${label(main)} is ${missed.why}: ${missed.failure.message}`)
        health.markDown({ why: missed.why, failure: missed.failure })
        problem = yield* this.#askBackup(options, entry, session, missed)
        if (problem === undefined) return
      }
      return yield* this.#giveUp(missed, entry, problem)
    }
  }

  /** How long to wait before asking the main model again; undefined when it is the backup's turn. */
  #patience(why: Outage, attempt: number, startedAt: number, triedAt: number): number | undefined {
    const patience = this.settings.patienceSeconds * 1000
    if (patience === 0) return undefined
    const now = Date.now()
    if (why === 'unreachable') return attempt === 0 && now - triedAt < SLOW_FAILURE_MS ? Math.min(SECOND_TRY_MS, patience) : undefined
    const left = startedAt + patience - now
    return left <= 0 ? undefined : Math.min(left, SECOND_TRY_MS * 2 ** Math.min(attempt, 2))
  }

  /** The same request to the main model once more, through DSH's normal path. */
  #again(options: GenerateOptions): Stream {
    this.#own.set(options, 1)
    return this.parts.llm.stream(options)
  }

  /** Pass on the main model's answer. Returns only when it failed before any output and the backup may step in. */
  async * #askMain(stream: Stream, main: Route, health: Health, session: Session): AsyncGenerator<StreamChunk, Missed | undefined> {
    let output = false
    const held: StreamChunk[] = []
    const answered = async (): Promise<void> => {
      output = true
      health.markUp()
      await this.parts.notices.mainAnswers(session, main)
    }
    for await (const chunk of stream) {
      if (chunk.type === 'usage' && !output) {
        held.push(chunk)
        continue
      }
      if (chunk.type === 'finish' && !output) {
        if (chunk.reason.kind === 'error') {
          const why = outageOf(chunk.reason.failure)
          if (why !== undefined) return { why, failure: chunk.reason.failure, chunks: [...held, chunk] }
          // A refusal comes from a server that is there.
          if (chunk.reason.failure.code !== 'TIMEOUT') health.markUp()
        } else if (chunk.reason.kind !== 'aborted') await answered()
      } else if (!output) await answered()
      yield* held.splice(0)
      yield chunk
    }
    yield* held
    return undefined
  }

  /** Answer with the backup. Returns why it could not, or undefined once the request is settled. */
  async * #askBackup(options: GenerateOptions, entry: Backup, session: Session, down: Down): AsyncGenerator<StreamChunk, string | undefined> {
    const main = { provider: options.provider, model: options.model }
    const { provider, model, reasoningEffort } = entry.backup
    const backup = { provider, model }
    const { signal } = options

    let call: Awaited<ReturnType<LlmRuntime['prepareCall']>>
    let imagesHidden = false
    try {
      // What the main model's provider filled in by itself is not the user's choice.
      const defaulted = isAgentLoopRequest(options) ? session.requestHeader()?.adapterDefaults ?? {} : {}
      const mainEfforts = options.reasoningEffort === undefined
        ? undefined
        : (await this.parts.llm.resolveModelInfo(main.provider, main.model, signal).catch(() => undefined))?.reasoning?.efforts.map((effort) => String(effort.id))
      const measured = isAgentLoopRequest(options) ? this.parts.measure?.(session) ?? 0 : 0
      call = await this.parts.llm.prepareCall(backup, signal, (_controls, info) => {
        const fitted = fit({
          options,
          promptTokens: Math.max(measured, estimateTokens(options)),
          defaulted,
          ...(reasoningEffort === undefined ? {} : { configuredEffort: reasoningEffort }),
          ...(mainEfforts === undefined ? {} : { mainEfforts }),
        }, info)
        imagesHidden = fitted.imagesHidden
        return fitted.controls
      })
      // DSH saves the chat before every request that carries its id; this one does not.
      await this.parts.sessions.flush(session)
    } catch (error) {
      if (signal?.aborted === true) {
        yield stopped()
        return undefined
      }
      return error instanceof DoesNotFit ? error.message : `it could not be used: ${textOf(error)}`
    }

    // The chat's id stays here: with it, DSH's own provider may attach the chat's log to the request.
    const { provider: _p, model: _m, reasoningEffort: _e, maxTokens: _t, temperature: _c, stop: _s, sessionId: _id, ...content } = options
    const request: GenerateOptions = Object.freeze({ ...content, ...call.config })
    this.#own.set(request, 1)

    let output = false
    let usage: Extract<StreamChunk, { type: 'usage' }> | undefined
    const record = (): void => {
      if (usage === undefined) return
      this.parts.notices.usage(session, {
        ...backup, insteadOf: main, usage: usage.usage, ...(options.purpose === undefined ? {} : { purpose: options.purpose }),
      })
      usage = undefined
    }
    for await (const chunk of call.stream(request)) {
      if (chunk.type === 'usage') {
        usage = chunk
        if (output) yield chunk
        continue
      }
      if (chunk.type === 'finish') {
        const { reason } = chunk
        if (reason.kind === 'error' && !output) return `it failed too: ${reason.failure.message}`
        if (!output && usage !== undefined) yield usage
        record()
        yield reason.kind === 'error' ? { type: 'finish', reason: { kind: 'error', failure: backupFailure(backup, reason.failure) } } : { type: 'finish', reason }
        // Without replayState: DSH would store the backup's private data under the main model's name.
        return undefined
      }
      if (!output) {
        output = true
        await this.parts.notices.backupAnswers(session, main, backup, down.why, down.failure, imagesHidden)
        if (usage !== undefined) yield usage
      }
      yield chunk
    }
    record()
    return undefined
  }

  /** The main model's own failure, so DSH treats it as it always would, with a word about the backup. */
  * #giveUp(missed: Missed, entry: Backup, problem: string): Generator<StreamChunk> {
    this.parts.log.warn(`backup-model: ${label(entry.backup)} was not used: ${problem}`)
    for (const chunk of missed.chunks) {
      yield chunk.type !== 'finish' ? chunk : {
        type: 'finish',
        reason: { kind: 'error', failure: { ...missed.failure, message: `${missed.failure.message} (The backup model ${label(entry.backup)} did not answer instead: ${problem}.)` } },
      }
    }
  }

  #healthOf(main: Route): Health {
    const key = label(main)
    let health = this.#health.get(key)
    if (health === undefined) {
      health = new Health(async () => {
        const back = await this.#check(main)
        if (back) this.parts.log.info(`backup-model: ${key} is back`)
        return back
      }, this.settings.checkSeconds * 1000)
      this.#health.set(key, health)
    }
    return health
  }

  /** One tiny request to the main model. Any real answer, even a refusal, means it is back. */
  async #check(main: Route): Promise<boolean> {
    const request: GenerateOptions = {
      ...main,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
      maxTokens: 1,
      purpose: CHECK_PURPOSE,
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    }
    this.#own.set(request, 1)
    for await (const chunk of this.parts.llm.stream(request)) {
      if (chunk.type === 'usage') continue
      if (chunk.type !== 'finish') return true
      if (chunk.reason.kind === 'aborted') return false
      return chunk.reason.kind !== 'error' || (outageOf(chunk.reason.failure) === undefined && chunk.reason.failure.code !== 'TIMEOUT')
    }
    return false
  }
}

function backupFailure(backup: Route, failure: LlmFailure): LlmFailure {
  const { offloadImages: _, ...rest } = failure
  return { ...rest, code: ACTED_ON.has(failure.code) ? 'UNKNOWN' : failure.code, message: `Backup model ${label(backup)}: ${failure.message}` }
}
