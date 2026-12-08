/**
 * Making a request written for the main model suit the backup: reasoning
 * effort, output limit, context window and images.
 *
 * @module @natgurlain/dsh-backup-model/fit
 */

import type { GenerateOptions, LlmCallControls, LlmResolvedModelInfo, ReasoningEffortId, RequestMessage } from '@deepseek-ai/dsh-llm'

/** Why this conversation can't be answered by the backup. The message is shown to the user. */
export class DoesNotFit extends Error {}

/** Effort names used by DSH's providers, from least to most. */
const LADDER = ['none', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
const OFF = new Set(['none', 'off'])
const rank = (effort: string): number => {
  const at = LADDER.indexOf(effort.toLowerCase())
  return at === 0 ? 1 : at
}

/**
 * The backup's effort closest to the one the main model was asked for.
 * @param wanted - the main model's effort, or undefined for "its default".
 * @param available - the backup's efforts, from least to most.
 * @param mainEfforts - the main model's efforts, used to place names the ladder does not know.
 * @returns a valid effort, or undefined to use the backup's own default.
 */
export function mapEffort(wanted: string | undefined, available: readonly string[], mainEfforts: readonly string[] = []): string | undefined {
  if (wanted === undefined || available.length === 0) return undefined
  if (available.includes(wanted)) return wanted
  if (OFF.has(wanted.toLowerCase())) return available.find((effort) => OFF.has(effort.toLowerCase())) ?? available[0]
  // Reasoning was asked for, so "off" is never the nearest match.
  const thinking = available.filter((effort) => !OFF.has(effort.toLowerCase()))
  if (thinking.length === 0) return undefined
  const from = rank(wanted)
  if (from >= 0 && thinking.every((effort) => rank(effort) >= 0)) {
    return thinking.reduce((best, effort) => Math.abs(rank(effort) - from) < Math.abs(rank(best) - from) ? effort : best)
  }
  // Unknown names: keep the same place between least and most.
  const scale = mainEfforts.filter((effort) => !OFF.has(effort.toLowerCase()))
  const at = scale.indexOf(wanted)
  if (at < 0) return undefined
  return thinking[scale.length === 1 ? Math.floor((thinking.length - 1) / 2) : Math.round(at / (scale.length - 1) * (thinking.length - 1))]
}

/** Rough tokens of a text: four plain characters, or one character of a non-Latin script, per token. */
function textTokens(text: string): number {
  let wide = 0
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) > 0x2e7f) wide++
  return wide + (text.length - wide) / 4
}

const IMAGE_TOKENS = 1_500

/** A rough size of the request. Only used when DSH has nothing better, and to check what it has. */
export function estimateTokens(options: Pick<GenerateOptions, 'messages' | 'tools' | 'system'>): number {
  let tokens = textTokens(options.system ?? '') + (options.tools === undefined ? 0 : textTokens(JSON.stringify(options.tools)))
  for (const message of options.messages) {
    tokens += 4
    for (const block of message.content) {
      if (block.type === 'text' || block.type === 'reasoning') tokens += textTokens(block.text)
      else if (block.type === 'image') tokens += IMAGE_TOKENS
      else tokens += textTokens(JSON.stringify(block))
    }
  }
  return Math.ceil(tokens)
}

const hasImage = (message: RequestMessage): boolean => message.content.some((block) => block.type === 'image')

/** Whether the user sent an image that no model has answered yet. */
function newUserImage(messages: readonly RequestMessage[]): boolean {
  const answered = messages.findLastIndex((message) => message.role === 'assistant')
  return messages.slice(answered + 1).some((message) => message.role === 'user' && hasImage(message))
}

export interface FitInput {
  options: GenerateOptions
  /** Best known size of the prompt. */
  promptTokens: number
  /** Controls the main model's provider filled in by itself; they say nothing about what the user wants. */
  defaulted: { reasoningEffort?: boolean; maxTokens?: boolean }
  /** The effort configured for this backup. */
  configuredEffort?: string
  mainEfforts?: readonly string[]
}

/** The least room for an answer that makes a switch worthwhile. */
const MIN_ANSWER_TOKENS = 1_024
/** Estimates are rough: count the prompt as a tenth larger. */
const MARGIN = 1.1

const thousands = (tokens: number): string => `${Math.round(tokens / 100) / 10}k`

/**
 * Choose the backup's request settings.
 * @returns settings the backup accepts, and whether older images are hidden from it.
 * @throws DoesNotFit when the backup can't take this conversation.
 */
export function fit(input: FitInput, info: Readonly<LlmResolvedModelInfo>): { controls: LlmCallControls; imagesHidden: boolean } {
  const { options } = input
  const blind = info.inputModalities !== undefined && !info.inputModalities.includes('image')
  if (blind && newUserImage(options.messages)) throw new DoesNotFit('it can\'t read the image in your message')

  const prompt = Math.ceil(input.promptTokens * MARGIN)
  const window = info.context?.contextWindow
  const room = window === undefined ? undefined : window - prompt
  if (room !== undefined && room < MIN_ANSWER_TOKENS) {
    throw new DoesNotFit(`this conversation is too long for it (about ${thousands(input.promptTokens)} tokens; it takes ${thousands(window!)})`)
  }

  const asked = input.defaulted.maxTokens === true ? undefined : options.maxTokens
  const limits = [asked, info.defaultMaxTokens].filter((limit) => limit !== undefined)
  const limit = limits.length === 0 ? undefined : Math.min(...limits)
  const maxTokens = limit === undefined || room === undefined ? limit : Math.min(limit, room)

  const efforts = info.reasoning?.efforts.map((effort) => String(effort.id)) ?? []
  const wanted = input.configuredEffort ?? (input.defaulted.reasoningEffort === true ? undefined : options.reasoningEffort)
  const effort = mapEffort(wanted, efforts, input.mainEfforts)

  return {
    controls: {
      ...(effort === undefined ? {} : { reasoningEffort: effort as ReasoningEffortId }),
      ...(maxTokens === undefined ? {} : { maxTokens }),
      ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
      ...(options.stop === undefined ? {} : { stop: options.stop }),
    },
    imagesHidden: blind && options.messages.some(hasImage),
  }
}
