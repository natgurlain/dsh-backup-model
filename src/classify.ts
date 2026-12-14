/**
 * Which failures of the main model may use the backup.
 *
 * Only two kinds do: the server can't be reached at all, or something answers
 * in its place that it is not available right now. Everything else (a bad key,
 * an invalid request, a context that is too long, a refusal, a rate limit, a
 * slow answer) is a real answer about this request, and is left alone.
 *
 * @module @natgurlain/dsh-backup-model/classify
 */

import type { LlmFailure } from '@deepseek-ai/dsh-llm'

/** `unreachable`: no connection. `unavailable`: 502, 503, 504, the model is still loading, or it could not be started. */
export type Outage = 'unreachable' | 'unavailable'

/** The only failure codes DSH gives to a connection or server problem. Any other code is never an outage. */
const POSSIBLE = new Set(['TRANSPORT', 'TIMEOUT', 'SERVER', 'RATE_LIMIT', 'PI_AI_ERROR', 'UNKNOWN', 'HTTP_502', 'HTTP_503', 'HTTP_504'])

const LOADING = /\bloading (?:the )?model\b|\bmodel\b.{0,40}\b(?:is |still |being |currently )*loading\b|\bmodel is (?:not yet|still not) (?:loaded|ready)\b/i
const NO_CONNECTION = /\bECONN(?:REFUSED|RESET|ABORTED)\b|\bE(?:HOST|NET)(?:UNREACH|DOWN)\b|\bENOTFOUND\b|\bEAI_[A-Z]+\b|\bEPIPE\b|\bETIMEDOUT\b|\bUND_ERR_(?:CONNECT_TIMEOUT|SOCKET)\b|connect timeout|connection (?:error|refused|reset|closed)|fetch failed|socket hang up|other side closed|network error|getaddrinfo/i
/** The server took the request and then closed the connection without an answer. */
const CUT_SHORT = /\bterminated\b|premature close|stream ended (?:before|without)/i

/**
 * A server that starts models on demand could not start this one. Such a
 * server may answer 200 at once, to keep the connection open while the model
 * loads, and report the failure inside the stream: then no status reaches DSH,
 * only the server's words (hangar's and llama-swap's here).
 */
const NOT_STARTED = /\bexited (?:during start|prematurely)\b|\bnot healthy after \d+ ?s\b|\bGPU(?:\(s\)|s)?\b.{0,60}\bnot free\b|\bno free GPU\b|\bcan't fit \S+: |\bis parked \(manual start required\)|\bnot (?:built|downloaded|prepared): hangar setup\b|\bunable to start (?:process|model)\b/i

/** The HTTP status of a failure: as reported, or leading the text ("503 Loading model"). */
export function statusOf(failure: LlmFailure): number | undefined {
  if (failure.status !== undefined) return failure.status
  const text = /^(?:HTTP )?([45]\d\d)\b/.exec(failure.message)?.[1] ?? /^HTTP_(\d{3})$/.exec(failure.code)?.[1]
  return text === undefined ? undefined : Number(text)
}

/**
 * Decide whether a failure means the main model is out of reach.
 * @param failure - what DSH recorded for the failed request.
 * @returns the kind of outage, or undefined when the backup must not be used.
 */
export function outageOf(failure: LlmFailure): Outage | undefined {
  if (!POSSIBLE.has(failure.code)) return undefined
  const status = statusOf(failure)
  if (status !== undefined) {
    if (status === 502 || status === 503 || status === 504) return 'unavailable'
    return status >= 500 && LOADING.test(failure.message) ? 'unavailable' : undefined
  }
  if (NO_CONNECTION.test(failure.message)) return 'unreachable'
  if (failure.code === 'TRANSPORT' && CUT_SHORT.test(failure.message)) return 'unavailable'
  return LOADING.test(failure.message) || NOT_STARTED.test(failure.message) ? 'unavailable' : undefined
}
