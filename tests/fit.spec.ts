import { describe, expect, it } from 'vitest'
import type { GenerateOptions, LlmResolvedModelInfo } from '@deepseek-ai/dsh-llm'
import { DoesNotFit, estimateTokens, fit, mapEffort } from '../src/fit.ts'

describe('reasoning effort', () => {
  it.each([
    ['high', ['low', 'medium', 'high'], 'high'],
    ['xhigh', ['low', 'medium', 'high'], 'high'],
    ['max', ['off', 'high'], 'high'],
    ['minimal', ['off', 'low', 'high'], 'low'],
    ['off', ['none', 'low'], 'none'],
    ['off', ['low', 'high'], 'low'],
    ['medium', ['off'], undefined],
    ['medium', [], undefined],
    [undefined, ['low', 'high'], undefined],
  ])('%s on %j is %s', (wanted, available, expected) => {
    expect(mapEffort(wanted, available)).toBe(expected)
  })

  it('places unknown names by their rank among the main model\'s', () => {
    expect(mapEffort('deep', ['low', 'medium', 'high'], ['off', 'quick', 'normal', 'deep'])).toBe('high')
    expect(mapEffort('quick', ['low', 'medium', 'high'], ['off', 'quick', 'normal', 'deep'])).toBe('low')
    expect(mapEffort('strange', ['low', 'high'])).toBeUndefined()
  })
})

const user = (text: string, image = false) => ({
  role: 'user' as const,
  content: [{ type: 'text' as const, text }, ...(image ? [{ type: 'image' as const, attachment: {} as never }] : [])],
})
const assistant = { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } as never
const options = (extra: Partial<GenerateOptions> = {}): GenerateOptions => ({ provider: 'home', model: 'm', messages: [user('hello')], ...extra })
const info = (extra: Partial<LlmResolvedModelInfo> = {}): LlmResolvedModelInfo => ({ provider: 'away', id: 'b', name: 'b', ...extra })
const base = { promptTokens: 100, defaulted: {} }

describe('fitting a request to the backup', () => {
  it('keeps the smaller output limit, and none that only the main model\'s provider chose', () => {
    expect(fit({ ...base, options: options({ maxTokens: 9000 }) }, info({ defaultMaxTokens: 4000 })).controls.maxTokens).toBe(4000)
    expect(fit({ ...base, options: options({ maxTokens: 500 }) }, info({ defaultMaxTokens: 4000 })).controls.maxTokens).toBe(500)
    expect(fit({ ...base, options: options({ maxTokens: 9000 }), defaulted: { maxTokens: true } }, info()).controls.maxTokens).toBeUndefined()
  })

  it('leaves the answer what the context window has room for', () => {
    const fitted = fit({ ...base, promptTokens: 10_000, options: options({ maxTokens: 32_000 }) }, info({ context: { contextWindow: 16_000 } }))
    expect(fitted.controls.maxTokens).toBe(5_000)
  })

  it('refuses a conversation that does not fit', () => {
    expect(() => fit({ ...base, promptTokens: 60_000, options: options() }, info({ context: { contextWindow: 32_000 } })))
      .toThrow(/too long for it \(about 60k tokens; it takes 32k\)/)
  })

  it('refuses a new image for a model that can\'t see, and says when older ones are hidden', () => {
    const blind = info({ inputModalities: ['text'] })
    expect(() => fit({ ...base, options: options({ messages: [user('look', true)] }) }, blind)).toThrow(DoesNotFit)
    const older = options({ messages: [user('look', true), assistant, user('thanks')] })
    expect(fit({ ...base, options: older }, blind).imagesHidden).toBe(true)
    expect(fit({ ...base, options: older }, info({ inputModalities: ['text', 'image'] })).imagesHidden).toBe(false)
    expect(fit({ ...base, options: older }, info()).imagesHidden).toBe(false)
  })

  it('uses the configured effort, then the chat\'s, and the backup\'s default for a defaulted one', () => {
    const reasoning = { efforts: [{ id: 'low' as never, name: 'Low' }, { id: 'high' as never, name: 'High' }] }
    const asked = options({ reasoningEffort: 'max' as never })
    expect(fit({ ...base, options: asked }, info({ reasoning })).controls.reasoningEffort).toBe('high')
    expect(fit({ ...base, options: asked, configuredEffort: 'low' }, info({ reasoning })).controls.reasoningEffort).toBe('low')
    expect(fit({ ...base, options: asked, defaulted: { reasoningEffort: true } }, info({ reasoning })).controls.reasoningEffort).toBeUndefined()
    expect(fit({ ...base, options: asked }, info()).controls.reasoningEffort).toBeUndefined()
  })

  it('counts non-Latin text by the character', () => {
    expect(estimateTokens({ messages: [user('漢'.repeat(400))] })).toBeGreaterThanOrEqual(400)
    expect(estimateTokens({ messages: [user('a'.repeat(400))] })).toBeLessThan(120)
  })
})
