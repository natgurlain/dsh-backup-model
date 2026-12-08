/**
 * `@natgurlain/dsh-backup-model`: a backup model for DeepSeek Harness.
 *
 * When the model you use can't be reached, the model you named as its backup
 * answers instead, the chat says so, and the main model takes over again as
 * soon as it answers. Does nothing until a backup is configured.
 *
 * @module @natgurlain/dsh-backup-model
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { Failover, type Backup } from './failover.ts'
import { label, Notices } from './notices.ts'

export { outageOf, type Outage } from './classify.ts'
export { estimateTokens, fit, mapEffort, DoesNotFit } from './fit.ts'
export { Failover, type Backup, type Settings, type Parts } from './failover.ts'
export { SWITCH_RECORD, USAGE_RECORD, type SwitchRecord, type UsageRecord, type Route } from './notices.ts'

export const name = 'backup-model'
export const inject = ['llm', 'sessions']

export interface Config {
  backups: Backup[]
  patienceSeconds: number
  checkSeconds: number
  neverFor: string[]
}

export const Config: z<Partial<Config>, Config> = z.object({
  backups: z.array(z.object({
    main: z.object({
      provider: z.string().required().description('Provider id of the model you normally use, as in DSH.'),
      model: z.string().description('Its model id. Leave out to cover every model of that provider.'),
    }).required(),
    backup: z.object({
      provider: z.string().required().description('Provider id of the backup. It must already be set up in DSH. It receives the whole conversation, including files and command output in it.'),
      model: z.string().required().description('Model id of the backup.'),
      reasoningEffort: z.string().description('Reasoning effort for the backup. Left out, the closest one to the chat\'s effort is used.'),
    }).required(),
  })).default([]).description('Off while empty. Each entry names a model and its backup. PRIVACY: when the main model can\'t be reached, the whole conversation is sent to the backup. If that is a cloud service, text you meant to keep on your own server leaves it.'),
  patienceSeconds: z.number().min(0).max(600).default(15).description('How long the main model may answer "not available" (502, 503, 504, model loading) before the backup takes over. A server that can\'t be reached at all is asked a second time after one second. 0 switches at the first failure.'),
  checkSeconds: z.number().min(1).max(3600).default(30).description('While the main model is down: seconds between checks whether it is back. A check asks it for a single token.'),
  neverFor: z.array(z.string()).default(['dreaming', 'session-title']).description('Kinds of background requests that never use the backup, by the purpose they carry. They fail as they would without this plugin.'),
}) as unknown as z<Partial<Config>, Config>

interface TokenMeter { measure(session: Session): { totalTokens: number } }

export function apply(ctx: Context, config: Config): void {
  const backups = config.backups.filter((entry) => {
    const same = entry.main.provider === entry.backup.provider && entry.main.model === entry.backup.model
    if (same) ctx.logger.warn(`backup-model: ${label(entry.backup)} can't be its own backup; entry ignored`)
    return !same
  })
  if (backups.length === 0) return

  for (const { main, backup } of backups) {
    ctx.logger.info(`backup-model: when ${main.provider}/${main.model ?? '*'} can't be reached, conversations are sent to ${label(backup)}`)
  }
  const log = { info: (text: string) => { ctx.logger.info(text) }, warn: (text: string) => { ctx.logger.warn(text) } }
  const notices = new Notices(ctx.sessions, log)
  const failover = new Failover({ ...config, backups }, {
    llm: ctx.llm,
    sessions: ctx.sessions,
    notices,
    log,
    measure: (session) => {
      try {
        return (ctx.get('tokenMeter' as never) as TokenMeter | undefined)?.measure(session).totalTokens
      } catch {
        return undefined
      }
    },
  })
  // Outermost, so DSH's own listeners see each request that is really sent, once.
  ctx.on('llm/stream', (options, next) => failover.handle(options, next), { global: true, prepend: true })
  ctx.on('session/event', (session, event) => event.type === 'turn/start' ? notices.turnStarted(session) as never : undefined, { global: true })
  ctx.effect(() => () => { failover.dispose() }, 'backup-model: stop checking')
}
