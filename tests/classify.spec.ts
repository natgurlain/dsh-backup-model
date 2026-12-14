import { describe, expect, it } from 'vitest'
import { outageOf } from '../src/classify.ts'

describe('which failures may use the backup', () => {
  it.each([
    ['TRANSPORT', 'Connection error.: fetch failed: connect ECONNREFUSED 127.0.0.1:8080'],
    ['TRANSPORT', 'Connection error.'],
    ['UNKNOWN', 'fetch failed'],
    ['TRANSPORT', 'read ECONNRESET'],
    ['TRANSPORT', 'getaddrinfo ENOTFOUND model.example'],
    ['TIMEOUT', 'Connection error.: Connect Timeout Error (UND_ERR_CONNECT_TIMEOUT)'],
    ['PI_AI_ERROR', 'getaddrinfo EAI_AGAIN model.example'],
  ])('unreachable: %s %s', (code, message) => {
    expect(outageOf({ code, message })).toBe('unreachable')
  })

  it.each([
    [{ code: 'SERVER', status: 502, message: 'Bad Gateway' }],
    [{ code: 'SERVER', status: 503, message: 'Service Unavailable' }],
    [{ code: 'SERVER', message: '504 status code (no body)' }],
    [{ code: 'RATE_LIMIT', status: 503, message: '503 overloaded, rate limited' }],
    [{ code: 'SERVER', status: 500, message: '500 Model is still loading' }],
    [{ code: 'SERVER', message: 'Loading model' }],
    [{ code: 'TRANSPORT', message: 'terminated' }],
    // Reported inside a stream that began with 200: no status, as DSH recorded them.
    [{ code: 'PI_AI_ERROR', message: 'qwen4-35b-a3b exited during start (code 1); see /home/me/hangar/run/qwen4-35b-a3b.log' }],
    [{ code: 'PI_AI_ERROR', message: "GPU(s) [0] not free: {0: 19454} MiB in use (> 768). Another process holds the card; some engines start in a slow mode if it isn't empty." }],
    [{ code: 'PI_AI_ERROR', message: 'no free GPU for big (needs 2 card(s) with 24000 MiB); running: nothing' }],
    [{ code: 'PI_AI_ERROR', message: 'big not healthy after 600s; see /x.log' }],
    [{ code: 'PI_AI_ERROR', message: "can't fit big: no GPU for it" }],
    [{ code: 'PI_AI_ERROR', message: 'big is parked (manual start required): run hangar up big' }],
  ])('unavailable: %o', (failure) => {
    expect(outageOf(failure)).toBe('unavailable')
  })

  it.each([
    [{ code: 'AUTH', status: 401, message: 'Unauthorized' }],
    [{ code: 'AUTH', status: 403, message: '403 connection refused by policy' }],
    [{ code: 'INVALID_REQUEST', status: 400, message: 'model is loading the wrong template' }],
    [{ code: 'PI_AI_ERROR', status: 404, message: '404 model not found, fetch failed' }],
    [{ code: 'RATE_LIMIT', status: 429, message: 'Too many requests' }],
    [{ code: 'CONTEXT_WINDOW_EXCEEDED', status: 503, message: 'maximum context length' }],
    [{ code: 'CONTENT_REFUSED', message: 'refused' }],
    [{ code: 'QUOTA', status: 503, message: 'quota exceeded' }],
    [{ code: 'SERVER', status: 500, message: 'Internal Server Error' }],
    [{ code: 'ABORTED', message: 'fetch failed' }],
    [{ code: 'PI_AI_ERROR', message: 'Tool call "bash": Unterminated string in JSON at position 908: {"command":"the process exited, no GPU"}' }],
    [{ code: 'INVALID_REQUEST', status: 400, message: 'model exited during start' }],
    [{ code: 'MISSING_CREDENTIAL', message: 'no key' }],
    // A slow answer is not a missing server.
    [{ code: 'TIMEOUT', message: 'pi-ai stream idle timeout after 300000ms' }],
    [{ code: 'TIMEOUT', message: 'Request timed out.' }],
    [{ code: 'EMPTY_RESPONSE', message: 'no content' }],
  ])('never: %o', (failure) => {
    expect(outageOf(failure)).toBeUndefined()
  })
})
