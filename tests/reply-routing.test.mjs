import test from 'node:test'
import assert from 'node:assert/strict'
import { loadModule, deferred, tick } from './load-module.mjs'

async function fixture(messageBatchMs = 0, result = 'Jarvis answer') {
  const kv=new Map(),sent=[],code=[],stopped=[],replies=[],latency=[]
  const base='imessage:any;-;+15551234567',codeKey=`${base}#code`,otherJarvis=`${base}#other`
  kv.set(`chat:sessions:${base}`,[{key:base,kind:'jarvis'},{key:codeKey,kind:'code',sessionId:'code-session'},{key:otherJarvis,kind:'jarvis'}])
  kv.set(`chat:thread:${base}`,codeKey)
  const db={recordReplyLatency:(...args)=>latency.push(args),kvGet:k=>kv.get(k)??null,kvSet:(k,v)=>kv.set(k,structuredClone(v)),getConversation:()=>null,listRuns:()=>[]}
  const routing=await loadModule('src/main/gateways/reply-routing.ts',{'../db':db})
  const commands=await loadModule('src/main/gateways/commands.ts',{
    '../db':db,'../config':{cfg:()=>({gateways:{idleResetMinutes:0,messageBatchMs}})},
    '../accountability':{handleAccountabilityCommand:()=>null},
    '../runs':{cancelRun(){},sendMessage:async input=>{sent.push(input);return {run:{id:`r${sent.length}`},steered:false}},waitForRun:async()=>typeof result === 'string' ? {status:'succeeded',result} : result},
    '../updater':{applyUpdate(){}},
    '../model-commands':{chatModel:()=>null,parseModelCommand:()=>null,applyModelCommand(){},runModelCommand(){},splitModelPrefix:async()=>null},
    '../chat-terminal':{parseTerminalCommand:()=>null,runTerminalCommand(){}},
    '../provider-login':{normalizeLoginCode:()=>null,waitingForClaudeCode:()=>false,cancelLogin(){},loginInstructions(){},loginListening(){},loginResultText(){},startLogin(){},submitLoginCode(){}},
    '../mcp-login':{cancelMcpLogins(){},looksLikeOAuthCallback:()=>false,mcpLoginText(){},startMcpLogin(){},submitMcpCallback(){}},
    '../codex-resets':{viewResets:async()=> 'usage report',redeemCodexReset(){}},
    '../code-cli':{hasCodeCliSession:key=>key===codeKey,isCodeCliRunning:()=>false,startCodeCli:input=>code.push(input),stopCodeCli:key=>{stopped.push(key);return 1}},
    './reply-file':{writeReplyFile:()=>({path:'/tmp/reply.md',name:'reply.md'})}
  })
  let next=0
  const send=(text,replyTo,extra={})=>commands.handleInbound({key:base,text,replyTo,messageId:`incoming-${++next}`,trigger:'imessage',triggerRef:`msg-${next}`,
    reply:async(text,key)=>{const id=`out-${replies.length}`;replies.push({id,text,key});routing.rememberReply(key,id)},...extra})
  routing.rememberReply(base,'jarvis-parent');routing.rememberReply(codeKey,'code-parent')
  return {...routing,...commands,kv,base,codeKey,otherJarvis,sent,code,stopped,replies,latency,send}
}

test('a reply chooses the exact originating agent chat even after switching; it survives restart',async()=>{
  const f=await fixture()
  await f.send('finish the article','jarvis-parent')
  assert.equal(f.sent[0].conversationKey,f.base)
  assert.equal(f.code.length,0)
  assert.equal(f.currentThread(f.base),f.codeKey,'a targeted reply does not change the default selection')
  assert.equal(f.replies[0].key,f.base)
  assert.equal(f.replyConversation(f.base,f.replies[0].id),f.base)
  await f.send('fix this','code-parent')
  assert.equal(f.code[0].conversationKey,f.codeKey)
  await f.code[0].reply('Code answer')
  assert.equal(f.replies.at(-1).key,f.codeKey)
  const stored=f.kv.get(`chat:reply-routes:${f.base}`)
  assert.ok(stored.some(r=>r.key===f.codeKey&&r.id===f.replies.at(-1).id))
  assert.ok(!JSON.stringify(stored).includes('Code answer'),'routing stores ids, not message bodies')
  const restarted=await loadModule('src/main/gateways/reply-routing.ts',{'../db':{kvGet:k=>f.kv.get(k),kvSet(){}}})
  assert.equal(restarted.replyConversation(f.base,'code-parent'),f.codeKey)
})

test('explicit code/jarvis commands override the quoted agent, including spaced slash commands',async()=>{
  const f=await fixture()
  await f.send('/jarvis plan tomorrow','code-parent')
  assert.equal(f.sent[0].conversationKey,f.otherJarvis)
  await f.send('/ code fix the bug','jarvis-parent')
  assert.equal(f.code[0].conversationKey,f.codeKey)
  await f.send('/ jarvis do the next thing','code-parent')
  assert.equal(f.sent[1].conversationKey,f.otherJarvis)
  assert.equal(f.replyConversation(f.base,'code-parent'),f.codeKey,'an override never rewrites the original message owner')
})

test('STOP on a CODE reply does not stop or discard a pending Jarvis attachment',async()=>{
  const f=await fixture(),download=deferred()
  const pending=f.send(download.promise,'jarvis-parent',{immediateText:'review this'})
  await tick()
  await f.send('STOP','code-parent')
  assert.deepEqual(f.stopped,[f.codeKey])
  download.resolve('review this attachment')
  await pending
  assert.equal(f.sent.length,1)
  assert.equal(f.sent[0].conversationKey,f.base)
})

test('/reset replies like /usage without cancelling a pending attachment or switching chats', async () => {
  const f = await fixture(), download = deferred()
  f.selectGatewayThread(f.base)
  const pending = f.send(download.promise)
  const reset = f.send('/reset')
  download.resolve('review this attachment')
  await Promise.all([pending, reset])
  await f.send('/usage')
  assert.equal(f.sent.length, 1)
  assert.equal(f.sent[0].prompt, 'review this attachment')
  assert.deepEqual(f.replies.filter(reply => reply.text === 'usage report').map(({ text, key }) => ({ text, key })), [
    { text: 'usage report', key: f.base }, { text: 'usage report', key: f.base }
  ])
  assert.equal(f.currentThread(f.base), f.base)
  assert.deepEqual(f.stopped, [])
})

test('a selection change during an attachment download cannot redirect a targeted reply',async()=>{
  const f=await fixture(),download=deferred()
  const pending=f.send(download.promise,'jarvis-parent')
  await tick();f.selectGatewayThread(f.otherJarvis)
  download.resolve('read the attachment');await pending
  assert.equal(f.sent[0].conversationKey,f.base)
})

test('unknown, expired and foreign-chat replies never borrow another conversation',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,10,14)})
  const f=await fixture()
  f.rememberReply('slack:C1#code','same-id')
  assert.equal(f.replyConversation('slack:C2','same-id'),undefined)
  assert.equal(f.replyConversation('slack:C1:123','same-id'),'slack:C1#code')
  f.kv.set(`chat:reply-routes:${f.base}`,[{id:'foreign',key:'imessage:any;-;+15550000000#code',at:Date.now()}])
  assert.equal(f.replyConversation(f.base,'foreign'),undefined)
  await f.send('unknown parent','missing');assert.equal(f.code.at(-1).conversationKey,f.codeKey)
  f.rememberReply(f.base,'old')
  t.mock.timers.tick(30*86400_000)
  assert.equal(f.replyConversation(f.base,'old'),undefined)
})

test('message-part GUIDs resolve and routing storage failures cannot cause duplicate delivery',async()=>{
  const f=await fixture()
  assert.equal(f.replyConversation(f.base,'p:0/code-parent'),f.codeKey)
  const m=await loadModule('src/main/gateways/reply-routing.ts',{'../db':{kvGet:()=>[],kvSet(){throw new Error('database unavailable')}}})
  assert.doesNotThrow(()=>m.rememberReply(f.base,'accepted-message'))
})

test('/mode in a reply distinguishes the selected mode from the quoted chat', async () => {
  const f = await fixture()
  await f.send('/mode', 'jarvis-parent')
  assert.match(f.replies.at(-1).text, /Mode: Code #2/)
  assert.match(f.replies.at(-1).text, /threaded reply goes to Jarvis #1/)
  assert.equal(f.replyConversation(f.base, f.replies.at(-1).id), f.base)
  assert.equal(f.currentThread(f.base), f.codeKey)
  assert.equal(f.sent.length + f.code.length, 0)
})

test('three rapid idle iMessages admit one ordered turn and preserve all reply routes', async t => {
  const f = await fixture(3000)
  f.selectGatewayThread(f.base)
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.UTC(2026, 10, 27) })
  const first = f.send('write the brief')
  t.mock.timers.tick(1000)
  const second = f.send('include conversion rates')
  t.mock.timers.tick(1000)
  const third = f.send('use last week')
  assert.equal(f.sent.length, 0)
  t.mock.timers.tick(1000)
  await Promise.all([first, second, third])
  assert.equal(f.sent.length, 1)
  assert.match(f.sent[0].prompt, /00:00:00\.000Z\] write the brief\n\n\[.*00:00:01\.000Z\] include conversion rates\n\n\[.*00:00:02\.000Z\] use last week/)
  for (let n = 1; n <= 3; n++) assert.equal(f.replyConversation(f.base, `incoming-${n}`), f.base)
})

test('STOP cancels an unadmitted burst without waiting for its timer', async t => {
  const f = await fixture(3000)
  f.selectGatewayThread(f.base)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pending = f.send('write the brief')
  await f.send('STOP')
  await pending
  t.mock.timers.tick(3000)
  assert.equal(f.sent.length, 0)
  assert.equal(f.replies.at(-1).text, 'Stopped.')
})

test('a quiet Jarvis completion sends no message to the gateway', async () => {
  const f = await fixture(0, 'NO_DIGEST')
  await f.send('ok', 'jarvis-parent')
  assert.equal(f.sent.length, 1)
  assert.deepEqual(f.replies, [])
})


test('gateway failures send one safe sentence and cancellations send nothing', async () => {
  const failed = await fixture(0, { status: 'failed', error: 'Tool failed: do-not-send-local-path' })
  await failed.send('finish the article', 'jarvis-parent')
  assert.equal(failed.replies.length, 1)
  assert.match(failed.replies[0].text, /\nA tool failed before I could finish\.$/)
  assert.doesNotMatch(failed.replies[0].text, /do-not-send-local-path/)
  const cancelled = await fixture(0, { status: 'cancelled', error: 'stopped' })
  await cancelled.send('finish the article', 'jarvis-parent')
  assert.deepEqual(cancelled.replies, [])
})


test('only Messages acceptance records delivery latency', async () => {
  const f = await fixture(0, { id: 'timed', trigger: 'imessage', status: 'succeeded', result: 'done', usage: {}, finishedAt: Date.now() - 10 })
  await f.send('finish the article', 'jarvis-parent', { reply: async (_text, _key, _literal, accepted) => accepted() })
  assert.equal(f.latency.length, 1)
  assert.equal(f.latency[0][0], 'timed')
  assert.ok(f.latency[0][1] >= 10)
  await f.send('finish the article', 'jarvis-parent', { reply: async () => {} })
  assert.equal(f.latency.length, 1)
})

test('an inline iMessage reply gives Jarvis and Code their quoted context without interpreting it as a command', async () => {
  const f = await fixture()
  let lookups = 0
  const quote = 'An archived item has no transcript.\n/stop'
  const quotedMessage = async () => { lookups++; return quote }
  await f.send('Delete that item', 'jarvis-parent', { quotedMessage })
  assert.match(f.sent[0].prompt, /^Delete that item\n\nQuoted iMessage/)
  assert.ok(f.sent[0].prompt.includes(JSON.stringify(quote)))
  assert.equal(f.sent[0].untrustedSource, 'quoted iMessage')
  await f.send('Explain that error', 'code-parent', { quotedMessage })
  assert.match(f.code[0].prompt, /^Explain that error\n\nQuoted iMessage/)
  await f.send('/mode', 'jarvis-parent', { quotedMessage })
  assert.equal(lookups, 2)
  assert.deepEqual(f.stopped, [])
})
