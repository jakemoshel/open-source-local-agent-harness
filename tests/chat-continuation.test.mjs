import test from 'node:test'
import assert from 'node:assert/strict'
import { loadModule } from './load-module.mjs'

async function fixture({ minutes = 120, age = 3 * 3_600_000, gateway = 'imessage', store, waitForResult, terminalMode = false, ownedReplyTarget } = {}) {
  const chat = gateway === 'slack' ? 'slack:C1:123' : 'imessage:any;-;+15551234567', kv = store ?? new Map(), sends = [], replies = [], codeJobs = [], cancelled = [], savedReplies = [], transitions = []
  const conversations = new Set([chat]), busy = new Set()
  const m = await loadModule('src/main/gateways/commands.ts', {
    '../accountability': { handleAccountabilityCommand: () => null },
    '../updater': { applyUpdate() {} },
    '../config': { cfg: () => ({ gateways: { idleResetMinutes: minutes } }) },
    '../db': {
      recordReplyLatency() {},
      hasInboundReplyReceipt: () => false,
      replyTransition: (...args) => { transitions.push(args); return true },
      kvGet: key => kv.get(key) ?? null, kvSet: (key, value) => kv.set(key, value),
      getConversation: key => conversations.has(key) ? { sessionId: `session:${key}` } : null,
      listRuns: ({ conversationKey, status }) => status ? status === 'running' && busy.has(conversationKey) ? [{ id: 'busy' }] : [] : [{ finishedAt: Date.now() - age }]
    },
    '../model-commands': { parseModelCommand: text => text === 'CODEX SOL' ? { kind: 'set' } : null, applyModelCommand() {}, runModelCommand: async () => 'switched', splitModelPrefix: async () => null, chatModel: key => key === chat ? { provider: 'claude', model: 'opus', effort: 'high' } : null },
    '../provider-login': { normalizeLoginCode: () => null, cancelLogin() {}, loginInstructions() {}, loginListening() {}, loginResultText() {}, startLogin() {}, submitLoginCode() {}, waitingForClaudeCode() {} },
    '../chat-terminal': { parseTerminalCommand: (key, text) => terminalMode && key === chat ? { kind: text === '/exit' ? 'exit' : 'run', input: text } : null, runTerminalCommand: async (_key, command) => { if (command.kind === 'exit') terminalMode = false; return 'shell' } },
    '../code-cli': { isCodeCliRunning: key => codeJobs.some(j => j.conversationKey === key), hasCodeCliSession: key => codeJobs.some(j => j.conversationKey === key), startCodeCli: input => { codeJobs.push(input) }, stopCodeCli: key => { const matching = codeJobs.filter(j => j.conversationKey === key); for (const job of matching) codeJobs.splice(codeJobs.indexOf(job), 1); return matching.length } },
    './approvals': { rememberChat() {}, answerApproval() {} },
    '../runs': { instantReply: (input, output) => {
      savedReplies.push({ input, output })
      return { id: 'code-result', status: 'succeeded', result: output }
    }, cancelRun: id => cancelled.push(id), sendMessage: async input => { sends.push(input); return { run: { id: 'next' }, steered: false } }, waitForRun: waitForResult ?? (async () => ({ status: 'succeeded', result: 'done' })) }
  })
  const turn = (text, key = chat, trigger = 'imessage') => m.interpretChat({ key, text, trigger, reply: async () => {} })
  const inbound = text => m.handleInbound({ key: chat, text, trigger: gateway, triggerRef: 'guid', ownedReplyTarget, reply: async (text, _key, _literal, _accepted, runId) => {
    if (runId) assert.equal(savedReplies.length, 1, 'save the complete result before contacting the gateway')
    replies.push(text)
  } })
  return { ...m, chat, kv, sends, replies, conversations, busy, codeJobs, cancelled, savedReplies, transitions, turn, inbound }
}

test('CODE is an explicit prefix and preserves its prompt for the standalone CLI', async () => {
  const f = await fixture()
  assert.deepEqual(f.parseCodeCommand('CODE\nfix the app\nkeep the tests'), { prompt: 'fix the app\nkeep the tests' })
  assert.deepEqual(f.parseCodeCommand('CODE: fix it'), { prompt: 'fix it' })
  assert.equal(f.parseCodeCommand('CODEX SOL HIGH'), null)
  assert.equal(f.parseCodeCommand('code review this'), null)
  assert.deepEqual(f.parseCodeCommand('CODE'), { prompt: '' })
  await f.inbound('CODE\nmake this change')
  assert.equal(f.sends.length, 0, 'the Jarvis provider does not receive the CODE prompt')
  assert.equal(f.codeJobs.length, 1)
  assert.equal(f.codeJobs[0].prompt, 'make this change')
  assert.deepEqual(f.replies, ['Code #2: started. /jarvis to switch.'])
  await f.codeJobs[0].reply('Codex CLI finished: ready')
  assert.equal(f.replies[1], '**Code 2**\nCodex CLI finished: ready')
})

test('a Code-mode result is saved and delivered to its original iMessage after switching chats', async () => {
  const f = await fixture({ ownedReplyTarget: 'iMessage;-;+15551234567' })
  await f.inbound('CODE inspect this project')
  const code = f.codeJobs[0]
  await f.inbound('/jarvis')
  await code.finalReply('The result is ready.')
  assert.equal(f.savedReplies[0].input.conversationKey, code.conversationKey)
  assert.equal(f.savedReplies[0].input.ownedReplyTarget, 'iMessage;-;+15551234567')
  assert.deepEqual(f.transitions, [['code-result', 'pending', 'sending'], ['code-result', 'sending', 'sent']])
  assert.match(f.replies.at(-1), /The result is ready/)
})

test('STOP cancels a standalone Codex run started through the chat command path', async () => {
  const f = await fixture()
  await f.inbound('CODE make a long change')
  await f.inbound('STOP')
  assert.equal(f.replies[1], 'Stopped.')
  assert.equal(f.sends.length, 0)
})

test('follow-up messages stay in the standalone Codex session instead of going to the Jarvis provider', async () => {
  const f = await fixture()
  await f.inbound('CODE inspect this project')
  await f.inbound('now fix the failing test')
  assert.equal(f.codeJobs.length, 2)
  assert.equal(f.codeJobs[1].prompt, 'now fix the failing test')
  assert.equal(f.sends.length, 0)
  assert.match(f.replies[1], /Code #2: follow-up received/)
  await f.inbound('NEW')
  await f.inbound('this is a fresh Jarvis chat')
  assert.equal(f.sends.length, 1, 'NEW clears the standalone session so the next ordinary prompt starts a Jarvis chat')
})

test('CONTINUE with a prompt keeps an idle thread and its explicit model choice', async () => {
  const f = await fixture()
  await f.inbound('CONTINUE finish the task!')
  assert.equal(f.sends[0].conversationKey, f.chat)
  assert.equal(f.sends[0].prompt, 'finish the task!')
  assert.equal(f.sends[0].model, 'opus')
  assert.equal(f.sends[0].effort, 'high')
  assert.equal(f.currentThread(f.chat), f.chat)
})

test('app selection updates shared gateway routing without merging unrelated app or gateway chats', async () => {
  const f = await fixture(), newer = f.resetIfIdle(f.chat)
  assert.equal(f.currentThread(f.chat), newer)
  f.selectGatewayThread(f.chat)
  assert.equal(f.currentThread(f.chat), f.chat)
  f.selectGatewayThread('ui:separate')
  f.selectGatewayThread('slack:another#selected')
  assert.equal(f.currentThread(f.chat), f.chat)
  assert.equal(f.currentThread('slack:another'), 'slack:another#selected')
  f.kv.set(`chat:continuedAt:${f.chat}`, Date.now() - 12 * 60_000)
  await f.inbound('next message from Messages')
  assert.equal(f.sends[0].conversationKey, f.chat, 'recent app activity in the selected thread prevents premature rotation')
})

test('bare continuation gives the next normal message a fresh idle window, not a permanent exemption', async () => {
  const f = await fixture()
  const result = await f.turn('Continue.')
  assert.equal(result.resumed, true)
  assert.equal(f.resetIfIdle(f.chat), null)
  f.kv.set(`chat:continuedAt:${f.chat}`, Date.now() - 3 * 3_600_000)
  assert.ok(f.resetIfIdle(f.chat))
})

test('CONTINUE after automatic idle rotation returns to the previous thread, preserving its session', async () => {
  const f = await fixture(), rotated = f.resetIfIdle(f.chat)
  f.conversations.add(rotated)
  await f.inbound('/resume finish this')
  assert.equal(f.currentThread(f.chat), f.chat)
  assert.equal(f.sends[0].conversationKey, f.chat)
  assert.equal(f.sends[0].prompt, 'finish this')
  assert.ok(f.conversations.has(rotated))
})

test('app explicitly selected old chats and model switches do not auto-rotate', async () => {
  const f = await fixture()
  assert.equal((await f.turn('hello', f.chat, 'ui')).key, undefined)
  assert.equal((await f.turn('CODEX SOL', f.chat, 'ui')).key, undefined)
  const rotated = f.resetIfIdle(f.chat)
  f.conversations.add(rotated)
  assert.equal((await f.turn('CONTINUE hello', rotated, 'ui')).key, undefined, 'app resumes selected chat, not its recap source')
})

test('ordinary lowercase continue remains prose and normal gateway idle rotation remains enabled', async () => {
  const f = await fixture()
  const turn = await f.turn('continue the task')
  assert.ok(turn.key)
  assert.equal(turn.prompt, 'continue the task')
  assert.equal(turn.resumed, undefined)
})

test('continuation cannot cross gateway boundaries or abandon active current work', async () => {
  const f = await fixture(), rotated = f.resetIfIdle(f.chat)
  f.conversations.add(rotated)
  f.busy.add(rotated)
  assert.match((await f.turn('CONTINUE', rotated)).reply, /STOP/)
  assert.equal(f.currentThread(f.chat), rotated)
  f.busy.clear()
  const foreign = 'imessage:another-chat'
  f.conversations.add(foreign)
  f.kv.set(`recapFrom:${rotated}`, foreign)
  assert.equal((await f.turn('/continue hello', rotated)).key, undefined)
  assert.equal(f.currentThread(f.chat), rotated)
})

for (const trigger of ['imessage', 'slack']) {
  test(`${trigger}: automatic idle rotation is silent, preserves recap, and answers once`, async () => {
    const f = await fixture({ gateway: trigger })
    await f.handleInbound({ key: f.chat, text: 'hello', trigger, triggerRef: 'guid', reply: async text => f.replies.push(text) })
    const next = f.sends[0].conversationKey
    assert.notEqual(next, f.chat)
    assert.equal(f.currentThread(f.chat), next)
    assert.equal(f.kv.get(`recapFrom:${next}`), f.chat)
    assert.equal(f.sends[0].model, undefined, 'old model override is not inherited')
    assert.deepEqual(f.replies, ['done'])
    await f.inbound('second message')
    assert.equal(f.sends[1].conversationKey, next, 'no duplicate rotation before the new thread has a conversation')
    assert.deepEqual(f.replies, ['done', 'done'])
  })
}

test('idle rotation is disabled at zero, skips active work, and only crosses the configured boundary', async () => {
  const disabled = await fixture({ minutes: 0 })
  assert.equal(disabled.resetIfIdle(disabled.chat), null)
  const active = await fixture()
  active.busy.add(active.chat)
  assert.equal(active.resetIfIdle(active.chat), null)
  assert.equal(active.currentThread(active.chat), active.chat)
  const recent = await fixture({ age: 119 * 60_000 })
  assert.equal(recent.resetIfIdle(recent.chat), null)
  const expired = await fixture({ age: 121 * 60_000 })
  const next = expired.resetIfIdle(expired.chat)
  assert.ok(next)
  assert.equal(expired.kv.get(`recapFrom:${next}`), expired.chat)
})

test('Jarvis and CODE switch independently without cancelling earlier work', async () => {
  const f = await fixture({ minutes: 0 })
  await f.inbound('work on the launch')
  f.busy.add(f.chat)
  await f.inbound('/code inspect the repo')
  const code = f.currentThread(f.chat)
  assert.notEqual(code, f.chat)
  assert.equal(f.codeJobs[0].conversationKey, code)
  await f.inbound('/jarvis')
  assert.equal(f.currentThread(f.chat), f.chat)
  await f.inbound('continue the launch')
  assert.equal(f.sends.at(-1).conversationKey, f.chat)
  assert.equal(f.sends.at(-1).model, 'opus')
  await f.inbound('/code')
  assert.equal(f.currentThread(f.chat), code)
  assert.equal(f.codeJobs.length, 1, 'selecting a chat does not start an empty CLI turn')
  await f.inbound('now run the tests')
  assert.equal(f.codeJobs.at(-1).conversationKey, code)
  assert.deepEqual(f.cancelled, [], 'switching must not stop the harness task')
  await f.inbound('/chats')
  assert.match(f.replies.at(-1), /Jarvis #1 · working/)
  assert.match(f.replies.at(-1), /Code #2 \(selected\) · working/)
  const { plainText } = await loadModule('src/main/gateways/types.ts')
  assert.match(plainText(f.replies.at(-1)), /Code #2 \(selected\)/, 'selection survives iMessage Markdown stripping')
})

test('multiple CLI chats keep distinct keys, stable numbers and selected STOP', async () => {
  const f = await fixture({ minutes: 0 })
  await f.inbound('/code task one')
  const first = f.currentThread(f.chat)
  await f.inbound('/code new task two')
  const second = f.currentThread(f.chat)
  assert.notEqual(first, second)
  await f.inbound('/chat 2')
  assert.equal(f.currentThread(f.chat), first)
  await f.inbound('/stop')
  assert.ok(f.codeJobs.some(j => j.conversationKey === second), 'another CLI chat keeps working')
  assert.ok(!f.codeJobs.some(j => j.conversationKey === first))
  await f.inbound('/jarvis new work on a separate task')
  const jarvis = f.currentThread(f.chat)
  assert.equal(f.sends.at(-1).conversationKey, jarvis)
  assert.equal(f.sends.at(-1).prompt, 'work on a separate task')
  await f.inbound('/chats')
  assert.match(f.replies.at(-1), /Code #2/)
  assert.match(f.replies.at(-1), /Code #3/)
  assert.match(f.replies.at(-1), /Jarvis #4 \(selected\)/)
  await f.inbound('/chat 99')
  assert.equal(f.currentThread(f.chat), jarvis, 'invalid selection leaves the current chat intact')
  assert.match(f.replies.at(-1), /No chat with that number/)
})

test('chat selection and standalone CLI session ids survive a harness reload', async () => {
  const store = new Map(), f = await fixture({ minutes: 0, store })
  await f.inbound('/code inspect the app')
  const code = f.currentThread(f.chat)
  f.codeJobs[0].onSession('codex-thread-abc')
  const reloaded = await fixture({ minutes: 0, store })
  await reloaded.inbound('fix the problem')
  assert.equal(reloaded.codeJobs[0].conversationKey, code)
  assert.equal(reloaded.codeJobs[0].resumeSession, 'codex-thread-abc')
  assert.equal(reloaded.sends.length, 0)
  await reloaded.inbound('/chat 1')
  assert.equal(reloaded.currentThread(reloaded.chat), reloaded.chat)
})

test('late replies retain their source label after switching chats', async () => {
  const { deferred, tick } = await import('./load-module.mjs')
  const done = deferred()
  const f = await fixture({ minutes: 0, waitForResult: () => done.promise })
  const harnessReply = f.inbound('do a long task')
  await tick(); await tick()
  await f.inbound('/code inspect the repo')
  done.resolve({ status: 'succeeded', result: 'launch ready' })
  await harnessReply
  assert.equal(f.replies.at(-1), '**Jarvis 1**\nlaunch ready')
  await f.inbound('/jarvis')
  await f.codeJobs[0].reply('repo inspected')
  assert.equal(f.replies.at(-1), '**Code 2**\nrepo inspected', 'the reply identifies its mode after switching back')
})

test('switching waits for earlier attachment admission so it cannot reroute the attachment', async () => {
  const { deferred, tick } = await import('./load-module.mjs')
  const file = deferred(), f = await fixture({ minutes: 0 })
  const pending = f.inbound(file.promise)
  const switching = f.inbound('/code')
  const next = f.inbound('inspect the repo')
  await tick(); await tick()
  assert.equal(f.sends.length, 0)
  file.resolve('summarize the attached document')
  await Promise.all([pending, switching, next])
  assert.equal(f.sends[0].conversationKey, f.chat)
  assert.equal(f.sends[0].prompt, 'summarize the attached document')
  assert.notEqual(f.codeJobs[0].conversationKey, f.chat)
  assert.equal(f.codeJobs[0].prompt, 'inspect the repo')
})

test('the short command menu shows the current destination and defers advanced commands', async () => {
  const f = await fixture({ minutes: 0 })
  await f.inbound('/')
  const help = f.replies.at(-1)
  assert.ok(help.length < 450, help.length)
  assert.match(help, /Jarvis #1 selected/)
  assert.match(help, /\/chats/)
  assert.doesNotMatch(help, /codex-reset|connect cancel|model default/)
  await f.inbound('/help more')
  assert.match(f.replies.at(-1), /codex-reset/)
  assert.match(f.replies.at(-1), /TASK <text>/)
})

test('chat numbers cannot select another gateway conversation', async () => {
  const store = new Map(), a = await fixture({ minutes: 0, store }), b = await fixture({ minutes: 0, store, gateway: 'slack' })
  await a.inbound('/code inspect private project')
  await b.inbound('/chat 2')
  assert.equal(b.currentThread(b.chat), b.chat)
  assert.equal(b.codeJobs.length, 0)
})

test('a Jarvis model command cannot silently run the harness inside a CLI chat', async () => {
  const f = await fixture({ minutes: 0 })
  await f.inbound('/code inspect the repo')
  await f.inbound('CODEX SOL')
  assert.match(f.replies.at(-1), /\/jarvis/)
  assert.equal(f.codeJobs.length, 1)
  assert.equal(f.sends.length, 0)
})

test('kind switches return to the last selected chat rather than the newest chat', async () => {
  const f = await fixture({ minutes: 0 })
  await f.inbound('first task')
  await f.inbound('/jarvis new second task')
  const newer = f.currentThread(f.chat)
  await f.inbound('/chat 1')
  await f.inbound('/code inspect the repo')
  await f.inbound('/jarvis')
  assert.equal(f.currentThread(f.chat), f.chat)
  assert.notEqual(f.currentThread(f.chat), newer)
})

test('explicit Jarvis selection leaves terminal mode before accepting normal messages', async () => {
  const f = await fixture({ minutes: 0, terminalMode: true })
  await f.inbound('/jarvis')
  await f.inbound('what is on my calendar')
  assert.equal(f.sends[0].prompt, 'what is on my calendar')
})

for (const command of ['JARVIS 1', '/jarvis 1', 'jarvis 1']) {
  test(`${command} routes text to the named harness chat`, async () => {
    const f = await fixture({ minutes: 0 })
    await f.inbound('first task')
    await f.inbound('/code inspect the repo')
    await f.inbound(`${command} check my calendar`)
    assert.equal(f.sends.at(-1).conversationKey, f.chat)
    assert.equal(f.sends.at(-1).prompt, 'check my calendar')
    assert.equal(f.currentThread(f.chat), f.chat)
    assert.equal(f.codeJobs.length, 1)
  })
}

for (const command of ['CODE 2', '/code 2', 'code 2']) {
  test(`${command} resumes the named CLI chat`, async () => {
    const f = await fixture({ minutes: 0 })
    await f.inbound('/code inspect the repo')
    const key = f.currentThread(f.chat)
    await f.inbound('/code new another repo')
    await f.inbound(`${command} fix the tests`)
    assert.equal(f.codeJobs.at(-1).conversationKey, key)
    assert.equal(f.codeJobs.at(-1).prompt, 'fix the tests')
    await f.inbound('/jarvis 2 wrong kind')
    assert.match(f.replies.at(-1), /No matching chat/)
    assert.equal(f.currentThread(f.chat), key)
  })
}

test('a numbered command without a message selects the existing chat', async () => {
  const f = await fixture({ minutes: 0 })
  await f.inbound('/code inspect the repo')
  const cli = f.currentThread(f.chat)
  await f.inbound('JARVIS 1')
  assert.equal(f.currentThread(f.chat), f.chat)
  await f.inbound('/code 2')
  assert.equal(f.currentThread(f.chat), cli)
  assert.equal(f.codeJobs.length, 1)
  assert.equal(f.sends.length, 0)
})

test('idle saved chats do not add headers; concurrent work does', async () => {
  const f = await fixture({ minutes: 0 })
  await f.inbound('first task')
  await f.inbound('/jarvis new second task')
  assert.equal(f.replies.at(-1), 'done', 'two saved chats, only one working')
  f.busy.add(f.chat)
  await f.inbound('next task')
  assert.equal(f.replies.at(-1), '**Jarvis 2**\ndone')
  const { plainText, slackText } = await loadModule('src/main/gateways/types.ts')
  assert.equal(plainText(f.replies.at(-1)), 'JARVIS 2\ndone')
  assert.equal(slackText(f.replies.at(-1)), '*Jarvis 2*\ndone')
  f.busy.clear()
  await f.inbound('last task')
  assert.equal(f.replies.at(-1), 'done', 'header disappears as soon as other work ends')
})

test('CLI replies retain a source header when both modes are available', async () => {
  const f = await fixture({ minutes: 0 })
  await f.inbound('/code first task')
  const first = f.codeJobs[0]
  await f.inbound('/code new second task')
  await first.reply('first result')
  assert.equal(f.replies.at(-1), '**Code 2**\nfirst result')
  await f.inbound('/stop')
  await first.reply('only chat left')
  assert.equal(f.replies.at(-1), '**Code 2**\nonly chat left')
})

test('mode check and short switches work without sending switch text to an agent', async () => {
  const f = await fixture({ minutes: 0 })
  await f.inbound('/mode')
  assert.match(f.replies.at(-1), /Mode: Jarvis #1/)
  await f.inbound('Code')
  await f.inbound('/mode')
  assert.match(f.replies.at(-1), /Mode: Code #2/)
  assert.equal(f.sends.length, 0)
  assert.equal(f.codeJobs.length, 0)
  await f.inbound('Code: inspect the repo')
  assert.equal(f.codeJobs.at(-1).prompt, 'inspect the repo')
  await f.inbound('Jarvis: check my calendar')
  assert.equal(f.sends.at(-1).prompt, 'check my calendar')
  assert.equal(f.currentThread(f.chat), f.chat)
  assert.match(f.replies.at(-1), /^\*\*Jarvis 1\*\*/)
})

test('colon switches preserve prompts that start with a number or the word new', async () => {
  const f = await fixture({ minutes: 0 })
  await f.inbound('Code: 2 tests are failing')
  const code = f.currentThread(f.chat)
  assert.equal(f.codeJobs.at(-1).prompt, '2 tests are failing')
  await f.inbound('Code: new endpoint needs tests')
  assert.equal(f.codeJobs.at(-1).prompt, 'new endpoint needs tests')
  assert.equal(f.codeJobs.at(-1).conversationKey, code)
  await f.inbound('Jarvis: 3 things I need for tomorrow')
  assert.equal(f.sends.at(-1).prompt, '3 things I need for tomorrow')
})

test('/mode names terminal mode without running a shell command or changing the selection', async () => {
  const f = await fixture({ minutes: 0, terminalMode: true })
  await f.inbound('/mode')
  assert.match(f.replies.at(-1), /Jarvis #1 \(terminal mode\)/)
  assert.equal(f.sends.length + f.codeJobs.length, 0)
  assert.equal(f.currentThread(f.chat), f.chat)
})

test('NEW CODE starts a distinct CLI and normal follow-ups stay on it', async () => {
  const f = await fixture({ minutes: 0 })
  await f.inbound('CODE first task')
  const first = f.currentThread(f.chat)
  await f.inbound('NEW CODE')
  const second = f.currentThread(f.chat)
  assert.notEqual(first, second)
  assert.equal(f.codeJobs[1].conversationKey, second)
  assert.equal(f.codeJobs[1].resumeSession, undefined)
  await f.inbound('follow up')
  assert.equal(f.codeJobs[2].conversationKey, second)
  await f.inbound('NEW CODE separate task')
  assert.notEqual(f.currentThread(f.chat), second)
  assert.equal(f.codeJobs[3].prompt, 'separate task')
  assert.equal(f.codeJobs[0].conversationKey, first)
})

test('/chat shows old active chats and recent chats but hides old idle chats without renumbering', async () => {
  const f = await fixture({ minutes: 0 })
  const old = Date.now() - 8 * 86_400_000
  f.kv.set(`chat:sessions:${f.chat}`, [
    { key: f.chat, kind: 'jarvis', lastUsedAt: old },
    { key: f.chat + '#aaa', kind: 'jarvis', lastUsedAt: old, title: 'old idle' },
    { key: f.chat + '#bbb', kind: 'jarvis', lastUsedAt: old, title: 'old active' },
    { key: f.chat + '#ccc', kind: 'code', lastUsedAt: Date.now(), title: 'recent code' }
  ])
  f.busy.add(f.chat + '#bbb')
  await f.inbound('/chat')
  assert.doesNotMatch(f.replies.at(-1), /old idle/)
  assert.match(f.replies.at(-1), /Jarvis #3 · working · old active/)
  assert.match(f.replies.at(-1), /Code #4 · ready · recent code/)
  await f.inbound('/chat 2')
  assert.equal(f.currentThread(f.chat), f.chat + '#aaa')
})

for (const next of ['inspect another repo', '/code inspect another repo']) {
  test(`idle CODE opens a fresh session for "${next}" without deleting history`, async () => {
    const f = await fixture()
    await f.inbound('/code first task')
    const job = f.codeJobs.shift()
    job.onSession('saved-codex-thread')
    const registry = `chat:sessions:${f.chat}`
    const old = Date.now() - 3 * 3_600_000
    f.kv.get(registry).find(chat => chat.key === job.conversationKey).lastUsedAt = old
    f.kv.set(`chat:codeActivity:${job.conversationKey}`, old)
    f.kv.set(`chat:continuedAt:${job.conversationKey}`, old)
    await f.inbound(next)
    const explicit = next.startsWith('/code')
    const fresh = explicit ? f.codeJobs.at(-1) : f.sends.at(-1)
    assert.ok(fresh, explicit ? 'explicit CODE opens Code' : 'ordinary text opens Jarvis')
    assert.notEqual(fresh.conversationKey, job.conversationKey)
    assert.equal(fresh.resumeSession, undefined)
    assert.equal(f.currentThread(f.chat), fresh.conversationKey)
    assert.equal(f.codeJobs.length, explicit ? 1 : 0)
    assert.equal(f.kv.get(registry).find(chat => chat.key === job.conversationKey).sessionId, 'saved-codex-thread')
    await f.inbound('/code 2 resume old work')
    assert.equal(f.codeJobs.at(-1).resumeSession, 'saved-codex-thread')
  })
}
