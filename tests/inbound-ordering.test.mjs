import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { loadModule, deferred, tick } from './load-module.mjs'

async function commands({ splitModelPrefix = async () => null, parseTerminalCommand = () => null, runTerminalCommand = async () => '', holdCompletion = () => () => {}, result = 'done', writeReplyFile = () => ({ path: '/tmp/reply.md', name: 'reply.md' }) } = {}) {
  const sent = [], replies = [], inputs = [], switches = [], values = new Map()
  const m = await loadModule('src/main/gateways/commands.ts', {
    '../accountability': { handleAccountabilityCommand: () => null },
    './reply-file': { writeReplyFile },
    '../maintenance': { holdCompletion },
    '../updater': { applyUpdate() {} },
    '../config': { cfg: () => ({ gateways: { idleResetMinutes: 0 } }) },
    '../db': { recordReplyLatency() {}, listRuns: () => [], getConversation() {}, kvGet: k => values.get(k) ?? null, kvSet: (k, v) => values.set(k, v) },
    './approvals': { rememberChat() {}, answerApproval() {} },
    '../chat-terminal': { parseTerminalCommand, runTerminalCommand },
    '../provider-login': { waitingForClaudeCode: () => false, normalizeLoginCode() {}, cancelLogin() {}, loginInstructions() {}, loginListening() {}, loginResultText() {}, startLogin() {}, submitLoginCode() {} },
    '../model-commands': {
      parseModelCommand: () => null, runModelCommand: async () => '', chatModel: () => null, splitModelPrefix,
      applyModelCommand: async (key) => { switches.push(key); return { text: 'Switched. It applies from your next message.', switched: true } }
    },
    '../runs': { cancelRun() {}, sendMessage: async (input) => { inputs.push(input); sent.push(input.prompt); return { run: { id: `r${sent.length}` }, steered: false } }, waitForRun: async () => ({ status: 'succeeded', result }) }
  })
  const send = (text) => m.handleInbound({ key: 'imessage:chat', text, trigger: 'imessage', triggerRef: 'g', reply: async (t) => { replies.push(t) } })
  return { m, sent, replies, send, inputs, switches }
}

test('a quick second text never overtakes a first one that is still resolving a model switch', async () => {
  const models = deferred()
  const c = await commands({ splitModelPrefix: async (t) => t.startsWith('CLAUDE OPUS ') ? (await models.promise, { command: { kind: 'set', provider: 'claude', model: 'opus' }, prompt: t.slice(12) }) : null })
  const first = c.send('CLAUDE OPUS refactor the parser')
  const second = c.send('and add tests')
  await tick(); await tick()
  assert.deepEqual(c.sent, [], 'the second message waits for the first to be admitted')
  models.resolve()
  await Promise.all([first, second])
  assert.deepEqual(c.sent, ['refactor the parser', 'and add tests'])
})

test('a command is answered at once even while an earlier message is still being admitted', async () => {
  const slow = deferred()
  const c = await commands({
    parseTerminalCommand: (_key, t) => t.startsWith('$ ') ? { kind: 'run', input: t.slice(2) } : t === '^C' ? { kind: 'key', key: 'ctrl-c' } : null,
    runTerminalCommand: async (_key, cmd) => cmd.kind === 'run' ? (await slow.promise, 'slept') : 'interrupted'
  })
  const sleeping = c.send('$ sleep 100')
  await c.send('^C')
  assert.deepEqual(c.replies, ['interrupted'], '^C must not wait behind the running command')
  slow.resolve()
  await sleeping
})

test('long text replies say exactly how much was cut and never split an emoji', async () => {
  const { m } = await commands()
  const text = 'a'.repeat(2499) + '😀' + 'b'.repeat(100)
  const out = m.textable(text)
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(out), 'no lone high surrogate')
  const kept = out.split('\n\n…')[0].length
  assert.match(out, new RegExp(`\\(${text.length - kept} more characters`))
})

test('message chunks never split a surrogate pair', async () => {
  const { chunk } = await loadModule('src/main/gateways/types.ts')
  const parts = chunk('x'.repeat(3999) + '🎉🎉', 4000)
  assert.equal(parts.join(''), 'x'.repeat(3999) + '🎉🎉')
  for (const p of parts) assert.ok(!/[\uD800-\uDBFF]$/.test(p) && !/^[\uDC00-\uDFFF]/.test(p), JSON.stringify(p.slice(-3)))
})

test('a schedule refused during an update pause is caught up as soon as admissions reopen', async () => {
  const bus = new EventEmitter(), runs = [], values = new Map()
  const db = await loadModule('src/main/db.ts', { './paths': { paths: { db: ':memory:' } } })
  db.openDb()
  let paused = true
  const schedules = [{ id: 'remind', name: 'Remind', cron: '', runAt: new Date(Date.now() - 5 * 60_000).toISOString(), prompt: 'call mom', enabled: true }]
  const s = await loadModule('src/main/scheduler.ts', {
    './watch': { checkWatch() { throw new Error('Unexpected watch check') } },
    './bus': { bus },
    './config': { cfg: () => ({ timezone: 'UTC' }), files: { schedules: { value: { schedules }, write: () => {} } }, hasGranolaConnection: () => false, MEMORY_INGEST_PROMPT: 'i', MEMORY_REVIEW_PROMPT: 'r' },
    './db': { getDb: db.getDb, getRun: () => null, kvGet: (k) => values.get(k) ?? null, kvSet: (k, v) => values.set(k, v), audit() {} },
    './maintenance': { holdCompletion: () => () => {} },
    './runs': { startRun: (input) => { if (paused) throw new Error('Admissions paused'); runs.push(input); return { id: input.jobRunId } }, waitForRun: () => new Promise(() => {}) },
    './schedule-notifications': { notifyScheduledRun: async () => {} }
  })
  s.startScheduler()
  try {
    assert.equal(runs.length, 0)
    paused = false
    bus.emit('admissions:resumed')
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(runs.length, 1, 'the catch-up runs now, not a minute later')
    assert.equal(runs[0].triggerRef, 'remind')
  } finally { s.stopScheduler(); db.getDb().close() }
})

test('a notice that fails to send neither drops the prompt nor holds the next message', async () => {
  const c = await commands({ splitModelPrefix: async (t) => t.startsWith('CLAUDE OPUS ') ? { command: { kind: 'set', provider: 'claude', model: 'opus' }, prompt: t.slice(12) } : null })
  let fail = true
  const reply = async (t) => { if (fail && /Switched/.test(t)) throw new Error('slack down'); c.replies.push(t) }
  await c.m.handleInbound({ key: 'slack:chat', text: 'CLAUDE OPUS refactor the parser', trigger: 'slack', triggerRef: 'g', reply })
  fail = false
  await c.m.handleInbound({ key: 'slack:chat', text: 'and add tests', trigger: 'slack', triggerRef: 'g', reply })
  assert.deepEqual(c.sent, ['refactor the parser', 'and add tests'])
})

test('STOP or NEW sent while an earlier prompt is still being admitted cancels it instead of saying nothing is running', async () => {
  const models = deferred()
  const c = await commands({ splitModelPrefix: async (t) => t.startsWith('CLAUDE OPUS ') ? (await models.promise, { command: { kind: 'set', provider: 'claude', model: 'opus' }, prompt: t.slice(12) }) : null })
  const first = c.send('CLAUDE OPUS delete the old branches')
  await c.send('STOP')
  assert.deepEqual(c.replies, ['Stopped.'])
  const after = c.send('what time is it')
  models.resolve()
  await Promise.all([first, after])
  assert.deepEqual(c.sent, ['what time is it'], 'the stopped prompt never starts; a later one still does')

  const again = deferred()
  const d = await commands({ splitModelPrefix: async (t) => t.startsWith('CLAUDE OPUS ') ? (await again.promise, { command: { kind: 'set' }, prompt: t.slice(12) }) : null })
  const pending = d.send('CLAUDE OPUS plan the trip')
  const fresh = d.send('NEW book flights instead')
  again.resolve()
  await Promise.all([pending, fresh])
  assert.deepEqual(d.sent, ['book flights instead'], 'NEW <text> drops what waited before it but keeps its own prompt')
})

test('/new with a prompt starts a fresh conversation and sends the prompt to it, not the old session', async () => {
  const c = await commands()
  await c.send('/new run the coding bug bash')
  assert.deepEqual(c.sent, ['run the coding bug bash'])
  assert.match(c.inputs[0].conversationKey, /^imessage:chat#/)
  assert.notEqual(c.inputs[0].conversationKey, 'imessage:chat')
})

test('STOP with nothing waiting or running still says so, and STOP typed in a terminal is not a chat stop', async () => {
  const c = await commands()
  await c.send('STOP')
  assert.deepEqual(c.replies, ['nothing running right now'])
  await c.send('hello there')
  assert.deepEqual(c.sent, ['hello there'], 'a STOP that found nothing does not poison later prompts')

  const slow = deferred()
  const t = await commands({
    parseTerminalCommand: (_key, text) => text.startsWith('$ ') || text === 'STOP' ? { kind: 'run', input: text } : null,
    runTerminalCommand: async (_key, cmd) => cmd.input.startsWith('$') ? (await slow.promise, 'ran') : 'typed'
  })
  const prior = t.send('$ make build')
  const stop = t.send('STOP')
  slow.resolve()
  await Promise.all([prior, stop])
  assert.ok(t.replies.includes('typed'))
})

test('a message still downloading its files keeps its place, yet STOP answers at once and cancels it', async () => {
  const c = await commands()
  const send = (text) => c.m.handleInbound({ key: 'slack:chat', text, trigger: 'slack', triggerRef: 'g', reply: async (t) => { c.replies.push(t) } })
  const file = deferred()
  const withFile = send(file.promise)
  const next = send('and summarize it')
  await tick(); await tick()
  assert.deepEqual(c.sent, [], 'a text after a file waits for the file')
  file.resolve('here is the doc\n\n(attached: /tmp/doc.pdf)')
  await Promise.all([withFile, next])
  assert.deepEqual(c.sent, ['here is the doc\n\n(attached: /tmp/doc.pdf)', 'and summarize it'])

  const d = await commands()
  const hung = deferred()
  const dsend = (text) => d.m.handleInbound({ key: 'slack:chat', text, trigger: 'slack', triggerRef: 'g', reply: async (t) => { d.replies.push(t) } })
  const stuck = dsend(hung.promise)
  await dsend('STOP')
  assert.deepEqual(d.replies, ['Stopped.'], 'STOP is not held behind a 90-second download')
  hung.resolve('a huge video')
  await stuck
  assert.deepEqual(d.sent, [], 'the stopped upload never starts a run')

  const e = await commands()
  const failed = e.m.handleInbound({ key: 'slack:chat', text: Promise.reject(new Error('boom')), trigger: 'slack', triggerRef: 'g', reply: async () => {} })
  await failed
  await e.send('still here')
  assert.deepEqual(e.sent, ['still here'], 'a rejected body neither throws nor wedges the chat')
})

test('after STOP cancels a hung download, the next message does not wait for that download', async () => {
  const c = await commands()
  const send = (text) => c.m.handleInbound({ key: 'imessage:chat', text, trigger: 'imessage', triggerRef: 'g', reply: async (t) => { c.replies.push(t) } })
  const hung = deferred()
  const stuck = send(hung.promise)
  await send('STOP')
  await send('hi again')
  assert.deepEqual(c.sent, ['hi again'], 'the new message runs while the cancelled download is still going')
  hung.resolve('UPDATE')
  await stuck
  assert.deepEqual(c.sent, ['hi again'])
  assert.deepEqual(c.replies.filter((r) => /update/i.test(r)), [], 'a cancelled body is never interpreted, not even as a command')
})

test('STOP settles a cancelled download immediately, including its update hold', async () => {
  let holds = 0
  const c = await commands({ holdCompletion: () => { holds++; return () => holds-- } })
  const file = deferred()
  const downloading = c.send(file.promise)
  assert.equal(holds, 1)
  await c.send('STOP')
  await downloading
  assert.equal(holds, 0, 'an unresolved cancelled download no longer blocks updates')
})

test('a second STOP cancels NEW after it cancelled a download; late lookups cannot change preferences', async () => {
  const models = deferred(), file = deferred()
  const c = await commands({ splitModelPrefix: async text => text.startsWith('CLAUDE OPUS ') ? (await models.promise, { command: { kind: 'set' }, prompt: text.slice(12) }) : null })
  const old = c.send(file.promise)
  const fresh = c.send('NEW CLAUDE OPUS book flights')
  await tick()
  await c.send('STOP')
  await Promise.all([old, fresh])
  models.resolve()
  await tick(); await tick()
  assert.deepEqual(c.sent, [])
  assert.deepEqual(c.switches, [], 'the cancelled prefix never applies a model switch')
  await c.send('hello again')
  assert.deepEqual(c.sent, ['hello again'])
})

test('a delayed NEW attachment and its following prompt both reach the new thread', async () => {
  const c = await commands(), file = deferred()
  const first = c.send(file.promise)
  const second = c.send('also check prices')
  file.resolve('NEW book flights')
  await Promise.all([first, second])
  assert.deepEqual(c.sent, ['book flights', 'also check prices'])
  assert.match(c.inputs[0].conversationKey, /^imessage:chat#/)
  assert.equal(c.inputs[1].conversationKey, c.inputs[0].conversationKey)
})

test('a cancelled model choice is never persisted after its catalog lookup finishes', async () => {
  const models = deferred(), saved = []
  const { applyModelCommand } = await loadModule('src/main/model-commands.ts', {
    './models': { listModels: () => models.promise, pickModel: () => 'opus' },
    './db': { kvGet: () => null, kvSet: (...args) => saved.push(args) },
    './config': { cfg: () => ({ providers: { claude: {} } }) }
  })
  let cancelled = false
  const switching = applyModelCommand('chat', { kind: 'set', provider: 'claude', model: 'opus' }, () => cancelled)
  cancelled = true
  models.resolve({ models: [], live: false })
  assert.deepEqual(await switching, { text: '', switched: false })
  assert.deepEqual(saved, [])
})

for (const length of [2500, 2501]) {
  test(`reply delivery at ${length} characters`, async () => {
    const full = '# ' + 'x'.repeat(length - 2), events = []
    const c = await commands({ result: full, writeReplyFile: text => {
      assert.equal(text, full)
      return { path: '/tmp/reply.md', name: 'reply.md' }
    } })
    await c.m.handleInbound({ key: 'slack:long', text: 'essay', trigger: 'slack', triggerRef: 'g',
      reply: async text => { events.push(text) },
      replyFile: async (path, name) => { events.push([path, name]) }
    })
    if (length === 2500) assert.deepEqual(events, [full])
    else { assert.match(events[0], /sending it as a file/); assert.deepEqual(events[1], ['/tmp/reply.md', 'reply.md']) }
  })
}

for (const noRetry of [false, true]) {
  test(`failed reply file delivery with noRetry=${noRetry}`, async () => {
    const full = 'x'.repeat(2600), events = []
    const c = await commands({ result: full })
    await c.m.handleInbound({ key: 'slack:failed', text: 'essay', trigger: 'slack', triggerRef: 'g',
      reply: async text => { events.push(text) },
      replyFile: async () => { throw Object.assign(new Error('upload failed'), { noRetry }) }
    })
    assert.equal(events.length, noRetry ? 2 : 3)
    assert.match(events[1], noRetry ? /may have gone through/ : /couldn't send/)
    if (!noRetry) assert.equal(events[2], c.m.textable(full))
  })
}

test('a channel without file support receives the cut reply', async () => {
  const full = 'x'.repeat(2600)
  const c = await commands({ result: full, writeReplyFile: () => { throw new Error('must not write a file') } })
  await c.send('essay')
  assert.deepEqual(c.replies, [c.m.textable(full)])
})

test('STOP as an attachment caption cancels waiting prompts without waiting for the download', async () => {
  const c = await commands(), download = deferred()
  const pending = c.send(download.promise)
  const stop = c.m.handleInbound({ key: 'imessage:chat', text: download.promise, immediateText: 'STOP', trigger: 'imessage', triggerRef: 'stop-caption', reply: async t => c.replies.push(t) })
  await stop
  await pending
  assert.deepEqual(c.replies, ['Stopped.'])
  assert.deepEqual(c.sent, [])
  download.resolve('STOP\n\nattachment path')
})

test('file-save failure falls back to text after admitting the task exactly once', async () => {
  const c = await commands({ result: 'x'.repeat(2600), writeReplyFile: () => { throw new Error('ENOSPC') } })
  let admitted = 0
  const replies = []
  await c.m.handleInbound({ key: 'imessage:save-failure', text: 'do work', trigger: 'imessage', triggerRef: 'g',
    onAdmit: () => { admitted++; assert.equal(c.sent.length, 0) },
    reply: async text => replies.push(text), replyFile: async () => { assert.fail('no file was saved') }
  })
  assert.equal(admitted, 1)
  assert.deepEqual(c.sent, ['do work'])
  assert.match(replies[0], /ENOSPC/)
  assert.equal(replies[1], c.m.textable('x'.repeat(2600)))
})
