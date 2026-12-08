/**
 * What the plugin writes into a chat's log: who is answering, and the tokens
 * the backup used.
 *
 * Both are DSH plugin records. They are never sent to a model, DSH skips them
 * when the plugin is gone, and the chat page shows the first kind (client.js).
 *
 * @module @natgurlain/dsh-backup-model/notices
 */

import type { LlmFailure, TokenUsage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionId, SessionStore } from '@deepseek-ai/dsh-session'
import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import { statusOf, type Outage } from './classify.ts'

export interface Route {
  provider: string
  model: string
}

/** `plugin:dsh-backup-model/switch`: from here on, this model answers. */
export interface SwitchRecord {
  to: 'backup' | 'main'
  main: Route
  backup: Route
  why?: Outage
  /** The main model's error. */
  detail?: string
  /** The backup can't read images; the ones in this chat were left out. */
  imagesHidden?: true
  /** A subagent of this chat, not the chat itself. */
  subagent?: true
}

/** `plugin:dsh-backup-model/usage`: the next answer in the log came from this model, not from the one DSH names. */
export interface UsageRecord extends Route {
  insteadOf: Route
  usage: TokenUsage
  purpose?: string
}

export const SWITCH_RECORD = 'plugin:dsh-backup-model/switch'
export const USAGE_RECORD = 'plugin:dsh-backup-model/usage'

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    'plugin:dsh-backup-model/switch': SwitchRecord
    'plugin:dsh-backup-model/usage': UsageRecord
  }
}

export const label = (route: Route): string => `${route.provider}/${route.model}`

/** Who answers in one chat, by main model. */
interface Chat {
  onBackup: Map<string, Route>
  /** Main models whose backup was already announced in the open turn. */
  shown: Set<string>
}

const DETAIL_CHARS = 200

const detailOf = (failure: LlmFailure): string => {
  const status = statusOf(failure)
  const text = failure.message.replace(/\s+/g, ' ').trim()
  const full = status === undefined || text.includes(String(status)) ? text : `${status} ${text}`
  return full.length > DETAIL_CHARS ? `${full.slice(0, DETAIL_CHARS - 1)}…` : full
}

const isRoute = (value: unknown): value is Route =>
  typeof value === 'object' && value !== null && typeof (value as Route).provider === 'string' && typeof (value as Route).model === 'string'

export class Notices {
  readonly #chats = new WeakMap<Session, Promise<Chat>>()

  constructor(
    private readonly sessions: Pick<SessionStore, 'get'>,
    private readonly log: { info(text: string): void; warn(text: string): void },
  ) {}

  /** A new turn announces the backup again, so every answer on screen says who wrote it. */
  async turnStarted(session: Session): Promise<void> {
    (await this.#chats.get(session))?.shown.clear()
  }

  /** The backup has begun to answer. */
  async backupAnswers(session: Session, main: Route, backup: Route, why: Outage, failure: LlmFailure, imagesHidden: boolean): Promise<void> {
    const key = label(main)
    for (const { chat, target, subagent } of await this.#targets(session)) {
      if (chat.shown.has(key)) continue
      chat.shown.add(key)
      chat.onBackup.set(key, backup)
      this.#append(target, SWITCH_RECORD, {
        to: 'backup', main, backup, why, detail: detailOf(failure),
        ...(imagesHidden ? { imagesHidden: true } : {}),
        ...(subagent ? { subagent: true } : {}),
      })
    }
  }

  /** The main model has begun to answer. Silent unless the chat was last told about the backup. */
  async mainAnswers(session: Session, main: Route): Promise<void> {
    const key = label(main)
    for (const { chat, target, subagent } of await this.#targets(session)) {
      const backup = chat.onBackup.get(key)
      if (backup === undefined) continue
      chat.onBackup.delete(key)
      chat.shown.delete(key)
      this.#append(target, SWITCH_RECORD, { to: 'main', main, backup, ...(subagent ? { subagent: true } : {}) })
    }
  }

  usage(session: Session, record: UsageRecord): void {
    this.#append(session, USAGE_RECORD, record)
  }

  #append<K extends typeof SWITCH_RECORD | typeof USAGE_RECORD>(session: Session, type: K, data: K extends typeof SWITCH_RECORD ? SwitchRecord : UsageRecord): void {
    try {
      appendPluginRecord(session, type, data as never)
    } catch (error) {
      // The answer matters more than the note about it.
      this.log.warn(`backup-model: could not write "${type}" to the chat: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** The chat itself and, for a subagent, the chat the user is looking at. */
  async #targets(session: Session): Promise<{ target: Session; chat: Chat; subagent: boolean }[]> {
    const targets = [{ target: session, chat: await this.#chat(session), subagent: false }]
    let top = session
    while (top.header.origin === 'subagent' && top.header.parentSession !== undefined) {
      const parent = this.sessions.get(top.header.parentSession as SessionId)
      if (parent === undefined || parent === top) break
      top = parent
    }
    if (top !== session) targets.push({ target: top, chat: await this.#chat(top), subagent: true })
    return targets
  }

  /** After a restart the log still says who answered last. */
  #chat(session: Session): Promise<Chat> {
    let chat = this.#chats.get(session)
    if (chat === undefined) {
      chat = readChat(session).catch(() => ({ onBackup: new Map(), shown: new Set() }))
      this.#chats.set(session, chat)
    }
    return chat
  }
}

async function readChat(session: Session): Promise<Chat> {
  const onBackup = new Map<string, Route>()
  for (const event of await session.readEvents()) {
    const record = pluginRecordOf(event)
    if (record?.type !== SWITCH_RECORD) continue
    const data = record.data as Partial<SwitchRecord> | null
    if (!isRoute(data?.main) || !isRoute(data.backup)) continue
    if (data.to === 'backup') onBackup.set(label(data.main), data.backup)
    else onBackup.delete(label(data.main))
  }
  return { onBackup, shown: new Set() }
}
