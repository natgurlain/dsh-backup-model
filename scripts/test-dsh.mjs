// The plugin in a real DSH, with two fake model servers on this machine: "home"
// (the main model) and "away" (its backup). DSH gets a home folder of its own.
//
//   pnpm run build && pnpm run test:dsh
//
// KEEP=1 leaves the host running at the end and prints its address, to look at
// the chat in a browser.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const cli = join(dirname(createRequire(import.meta.url).resolve('@deepseek-ai/dsh/package.json')), 'lib/bin.js')
assert(existsSync(join(root, 'lib/client.js')), 'Run `pnpm run build` first.')

const directory = await mkdtemp(join(tmpdir(), 'dsh-two-models-'))
const workspace = join(directory, 'workspace')
await mkdir(workspace)
const SWITCH = 'plugin:dsh-backup-model/switch'
const USAGE = 'plugin:dsh-backup-model/usage'

// --- fake model servers ------------------------------------------------------

const textOf = (message) => typeof message?.content === 'string' ? message.content : (message?.content ?? []).map((part) => part.text ?? '').join('\n')

/** An OpenAI-style server. `mode`: 'ok', an HTTP status, 'reset' (no answer) 'cut' (loses the connection after some text) or 'die' (the same, and then the server is gone). */
class ModelServer {
  mode = 'ok'
  requests = []
  #server
  #port = 0
  constructor(name) { this.name = name }
  get port() { return this.#port }

  async up(mode = 'ok') {
    this.mode = mode
    if (this.#server !== undefined) return
    this.#server = createServer((request, response) => { this.#answer(request, response).catch(() => response.destroy()) })
    this.#server.listen(this.#port, '127.0.0.1')
    await once(this.#server, 'listening')
    this.#port = this.#server.address().port
  }

  async down() {
    const server = this.#server
    this.#server = undefined
    if (server === undefined) return
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }

  /** Requests of a conversation, without titles and the plugin's own checks. */
  get chats() { return this.requests.filter((body) => body.tools !== undefined) }
  get checks() { return this.requests.filter((body) => (body.max_tokens ?? body.max_completion_tokens) === 1) }

  async #answer(request, response) {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}')
    this.requests.push(body)
    if (this.mode === 'reset') return request.socket.destroy()
    if (typeof this.mode === 'number') {
      response.writeHead(this.mode, { 'content-type': 'application/json' })
      return response.end(JSON.stringify({ error: { message: { 400: 'invalid request', 401: 'invalid api key', 503: 'Loading model' }[this.mode], code: this.mode } }))
    }
    const last = body.messages?.at(-1)
    const asksForSubagent = last?.role === 'user' && textOf(last).includes('START A SUBAGENT')
    const base = { id: `chatcmpl-${randomUUID()}`, object: 'chat.completion.chunk', created: 1, model: body.model }
    const send = (data) => response.write(`data: ${JSON.stringify({ ...base, ...data })}\n\n`)
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const delta = asksForSubagent
      ? { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'subagent', arguments: JSON.stringify({ description: 'Small task', prompt: 'CHILD TASK: say hello' }) } }] }
      : { content: `Answer from ${this.name}.` }
    send({ choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] })
    if (this.mode === 'cut' || this.mode === 'die') {
      await delay(200)
      if (this.mode === 'die') return this.down()
      return request.socket.destroy()
    }
    send({ choices: [{ index: 0, delta: {}, finish_reason: asksForSubagent ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 7, total_tokens: 107 } })
    response.end('data: [DONE]\n\n')
  }
}

// --- the real DSH ------------------------------------------------------------

const env = { ...process.env, DSH_HOME: join(directory, 'home'), DSH_TELEMETRY_DISABLED: '1' }

async function run(args) {
  const child = spawn(process.execPath, [cli, ...args], { cwd: directory, env, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout.on('data', (data) => { output += data })
  child.stderr.on('data', (data) => { output += data })
  const [code] = await once(child, 'exit')
  assert.equal(code, 0, output)
}

async function waitFor(check, what, timeout = 60_000) {
  for (const deadline = Date.now() + timeout; Date.now() < deadline; await delay(100)) {
    const value = await check()
    if (value) return value
  }
  throw new Error(`Timed out waiting for ${what}`)
}

const home = new ModelServer('home')
const away = new ModelServer('away')
const backups = [
  '    backups:',
  '      - main: { provider: home, model: main-model }',
  '        backup: { provider: away, model: backup-model }',
]

async function startDsh(config, token = randomUUID()) {
  const provider = (name, port, model, lines) => [
    `      ${name}:`, '        api: openai-completions', `        baseURL: http://127.0.0.1:${port}/v1`,
    '        headers:', '          Authorization: Bearer not-a-key',
    '        models:', `          - id: ${model}`, ...lines.map((line) => `            ${line}`),
  ]
  const patch = join(directory, `${randomUUID()}.yml`)
  await writeFile(patch, [
    ...(config === undefined ? [] : ['- id: backup-model', '  config:', ...config]),
    '- id: tool-registry-native', '  disabled: false',
    '- id: tool-registry-ptc', '  disabled: true',
    '- id: agent-default-model', '  config:', '    provider: home', '    model: main-model', '    reasoningEffort: xhigh',
    '- id: llm-pi-ai', '  config:', '    providers:',
    ...provider('home', home.port, 'main-model', ['contextWindow: 200000', 'maxTokens: 64000', 'reasoningEfforts: { low: low, high: high, xhigh: xhigh }']),
    ...provider('away', away.port, 'backup-model', ['contextWindow: 100000', 'maxTokens: 5000', 'reasoningEfforts: { low: low, medium: medium, high: high }']),
    '- insert:', '    - id: backup-model-probe', `      name: ${JSON.stringify(pathToFileURL(join(root, 'scripts/fixtures/probe.mjs')).href)}`,
    '      config:', `        token: ${token}`, '',
  ].join('\n'))
  const child = spawn(process.execPath, [cli, 'web', '--patch', patch, '--no-open', '--port', '0'], { cwd: directory, env, stdio: ['ignore', 'pipe', 'pipe'] })
  const dsh = { log: '' }
  child.stdout.on('data', (data) => { dsh.log += data })
  child.stderr.on('data', (data) => { dsh.log += data })
  dsh.stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return
    const exit = once(child, 'exit')
    child.kill('SIGTERM')
    const timer = setTimeout(() => child.kill('SIGKILL'), 10_000)
    await exit
    clearTimeout(timer)
  }
  const probe = await waitFor(() => {
    assert.equal(child.exitCode, null, dsh.log)
    return /dsh web: http/.test(dsh.log) && dsh.log.match(/backup-model probe: (\S+)/)?.[1]
  }, 'DSH to start', 240_000).catch(async (error) => { await dsh.stop(); throw new Error(`${error.message}\n${dsh.log}`) })
  const post = async (body) => {
    const response = await fetch(probe, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) })
    const result = await response.json()
    assert(response.ok, `${JSON.stringify(body)}: ${result?.error}`)
    return result
  }
  const rpc = (method, request) => post({ rpc: { namespace: 'session', method, args: { request } } })
  dsh.subagents = (id) => post({ subagentsOf: id })
  dsh.events = (id) => post({ log: id })
  dsh.create = async () => {
    const created = await rpc('create', { cwd: workspace })
    return typeof created === 'string' ? created : created.sessionId
  }
  const idle = async (id) => !(await rpc('state', { sessionId: id })).running
  /** One turn; returns the events it added. */
  dsh.turn = async (id, text, before) => {
    before ??= (await dsh.events(id)).length
    await rpc('prompt', { requestId: randomUUID(), sessionId: id, mode: 'queue', content: [{ type: 'text', text }] })
    await waitFor(async () => ((await dsh.events(id)) ?? []).slice(before).some((event) => event.type === 'turn/end') && await idle(id), `the turn "${text}"`, 120_000)
    return (await dsh.events(id)).slice(before)
  }
  dsh.url = dsh.log.match(/dsh web: (\S+)/)[1]
  return dsh
}

const ofType = (events, type) => events.filter((event) => event.type === type)
const answerOf = (events) => ofType(events, 'assistant/message').map((event) => textOf(event.data.message)).join('\n')
const switches = (events) => ofType(events, SWITCH).map((event) => event.data.to)
/** What a chat would continue with: every model it was set to or asked. */
const routes = (events) => new Set(events.filter((event) => event.type === 'request/header' || event.type === 'model/selection')
  .map((event) => JSON.stringify([...JSON.stringify(event.data).matchAll(/"(?:provider|model)":"([^"]+)"/g)].map((match) => match[1]))))

const passed = []
const ok = (text) => { passed.push(text); console.log(`ok  ${text}`) }
let dsh
try {
  await home.up()
  await away.up()
  await run(['plugin', '--profile', 'web', 'add', '-w', `@natgurlain/dsh-backup-model@link:${root.replace(/\/$/, '')}`])

  // 1. Installed, but no backup named.
  dsh = await startDsh(undefined)
  {
    const chat = await dsh.create()
    assert.equal(answerOf(await dsh.turn(chat, 'Hello')), 'Answer from home.')
    await home.down()
    const events = await dsh.turn(chat, 'Hello again')
    assert.equal(answerOf(events), '')
    assert.equal(away.requests.length, 0)
    const log = JSON.stringify(await dsh.events(chat))
    assert(!log.includes('plugin:dsh-backup-model'))
    ok('not configured: with the main model down the turn fails as always, and the other provider gets nothing')
  }
  await dsh.stop()

  // 2. With a backup.
  await home.up()
  dsh = await startDsh([...backups, '    patienceSeconds: 3', '    checkSeconds: 2'])
  const chat = await dsh.create()
  {
    assert.equal(answerOf(await dsh.turn(chat, 'First question')), 'Answer from home.')
    assert.equal(away.requests.length, 0)
    ok('main model up: it answers, the backup gets nothing')

    await home.down()
    const startedAt = Date.now()
    const events = await dsh.turn(chat, 'Second question')
    const seconds = (Date.now() - startedAt) / 1000
    assert.equal(answerOf(events), 'Answer from away.')
    const [notice] = ofType(events, SWITCH)
    assert.equal(notice.data.to, 'backup')
    assert.equal(notice.data.why, 'unreachable')
    assert(notice.seq < ofType(events, 'assistant/message')[0].seq, 'the notice comes before the answer')
    assert(!ofType(events, 'assistant/attempt').length, 'DSH saw no failed attempt')
    ok(`main model down: the backup answered after ${seconds.toFixed(1)} s, with a notice before the answer ("${notice.data.detail}")`)

    const [request] = away.chats
    assert.equal(request.model, 'backup-model')
    assert.equal(request.reasoning_effort, 'high', 'xhigh became the backup\'s highest')
    assert((request.max_tokens ?? request.max_completion_tokens) <= 5000)
    assert(JSON.stringify(request.messages).includes('First question') && JSON.stringify(request.messages).includes('Answer from home.'))
    ok('the backup got the whole conversation, effort "xhigh" as "high", and its own output limit')

    const [usage] = ofType(events, USAGE)
    assert.deepEqual([usage.data.provider, usage.data.model, usage.data.usage.outputTokens], ['away', 'backup-model', 7])
    ok('the log names the model that really used the tokens')
  }
  {
    const before = away.chats.length
    const events = await dsh.turn(chat, 'START A SUBAGENT')
        const childEvents = await waitFor(async () => (await dsh.subagents(chat)).find((found) => ofType(found, 'turn/end').length > 0), 'the subagent to finish')
    assert.equal(answerOf(childEvents), 'Answer from away.')
    assert.deepEqual(switches(childEvents), ['backup'])
    assert(away.chats.length >= before + 2)
    await waitFor(async () => ofType(await dsh.events(chat), SWITCH).length >= 2, 'the notice')
    assert.equal(switches(events)[0], 'backup')
    ok('a subagent is answered by the backup too, and its chat says so')
    assert(away.requests.every((body) => body.tools !== undefined), 'no title request went to the backup')
    ok('chat titles never went to the backup')
  }
  // The subagent's result starts another turn in the chat; let it end.
  await delay(3_000)
  {
    await home.up()
    const before = home.requests.length
    await waitFor(() => home.checks.length > 0 && home.requests.length > before, 'a check of the main model', 10_000)
    await delay(500)
    const asked = away.requests.length
    const events = await dsh.turn(chat, 'Third question')
    assert.equal(answerOf(events), 'Answer from home.')
    assert.deepEqual(switches(events), ['main'])
    assert.equal(away.requests.length, asked)
    ok(`main model back: found by a check asking for one token, the next turn used it again and the chat says so`)
    assert.deepEqual(switches(await dsh.turn(chat, 'Fourth question')), [])
    const all = await dsh.events(chat)
    assert.deepEqual([...routes(all)], [JSON.stringify(['home', 'main-model'])])
    ok('the chat\'s own model was home/main-model in every entry of its log')
    const trace = /.{0,100}(?:ECONNREFUSED|plugin:dsh-backup-model|away[/"]).{0,100}/
    assert.equal(JSON.stringify(home.chats.at(-1)).match(trace)?.[0], undefined, 'something about the switch reached the model')
    ok('nothing about the switch was sent to the main model')
  }
  const mainIsBack = async () => {
    await home.up()
    await waitFor(async () => answerOf(await dsh.turn(await dsh.create(), 'Back?')) === 'Answer from home.', 'the main model')
  }
  for (const status of [401, 400]) {
    await home.up(status)
    const asked = away.requests.length
    const events = await dsh.turn(await dsh.create(), `Expect ${status}`)
    assert.equal(answerOf(events), '')
    assert.equal(away.requests.length, asked)
    assert.deepEqual(switches(events), [])
    ok(`a ${status} from the main model does not switch`)
  }
  {
    await home.up('cut')
    const asked = away.requests.length
    const before = home.chats.length
    const events = await dsh.turn(await dsh.create(), 'Expect a cut')
    assert.equal(away.requests.length, asked)
    assert.deepEqual(switches(events), [])
    ok(`a connection lost in the middle of an answer does not switch (DSH asked the main model ${home.chats.length - before} times)`)
  }
  {
    await home.up('die')
    const events = await dsh.turn(await dsh.create(), 'Expect a crash')
    assert.equal(answerOf(events), 'Answer from away.')
    const first = events.findIndex((event) => event.type === 'assistant/attempt')
    assert(first >= 0 && first < events.findIndex((event) => event.type === SWITCH))
    ok('a server that crashes in the middle of an answer: DSH drops that answer, asks again, and the backup writes a new one')
    await mainIsBack()
  }
  {
    await home.up(503)
    const before = home.chats.length
    const startedAt = Date.now()
    const events = await dsh.turn(await dsh.create(), 'Expect 503')
    assert.equal(answerOf(events), 'Answer from away.')
    const [notice] = ofType(events, SWITCH)
    assert.equal(notice.data.why, 'unavailable')
    assert(Date.now() - startedAt >= 3_000)
    assert(home.chats.length - before >= 2)
    ok(`a model still loading (503) gets its 3 s and ${home.chats.length - before} tries, then the backup answers ("${notice.data.detail}")`)
    const tries = home.chats.length
    assert.equal(answerOf(await dsh.turn(await dsh.create(), 'Another chat')), 'Answer from away.')
    assert.equal(home.chats.length, tries)
    ok('while it is known to be down, no chat asks it or waits for it')
  }
  {
    const events = await dsh.turn(await dsh.create(), 'word '.repeat(120_000))
    assert.equal(answerOf(events), '')
    assert.match(JSON.stringify(events), /The backup model away\/backup-model did not answer instead: this conversation is too long for it/)
    ok('a conversation too long for the backup is not sent to it, and the error says so')
  }
  {
    await mainIsBack()
    await home.up('reset')
    const events = await dsh.turn(await dsh.create(), 'Expect a reset')
    assert.equal(answerOf(events), 'Answer from away.')
    ok(`a connection reset before any output switches ("${ofType(events, SWITCH)[0].data.detail}")`)
  }
  {
    // A restart during the outage: the chat still belongs to its main model.
    await home.down()
    assert.equal(answerOf(await dsh.turn(chat, 'Fifth question')), 'Answer from away.')
    const length = (await dsh.events(chat)).length
    await dsh.stop()
    await home.up()
    dsh = await startDsh([...backups, '    patienceSeconds: 3', '    checkSeconds: 2'])
    const events = await dsh.turn(chat, 'Sixth question', length)
    assert.equal(answerOf(events), 'Answer from home.')
    assert.deepEqual(switches(events), ['main'])
    assert.deepEqual([...routes(await dsh.events(chat))], [JSON.stringify(['home', 'main-model'])])
    ok('DSH restarted during an outage: the chat goes on with its main model and says so')
  }
  console.log(`\n${passed.length} checks passed with DSH in ${directory}`)
  if (process.env.KEEP) {
    console.log(`DSH: ${dsh.log.match(/http:\/\/\S+/g)?.join(' ')}\nhome: ${home.port}, away: ${away.port}. Ctrl+C to stop.`)
    await once(process, 'SIGINT')
  }
} catch (error) {
  console.error(dsh?.log.slice(-4000))
  throw error
} finally {
  await dsh?.stop()
  await home.down()
  await away.down()
  if (!process.env.KEEP) await rm(directory, { recursive: true, force: true })
}
