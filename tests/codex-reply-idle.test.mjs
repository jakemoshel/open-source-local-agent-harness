import test from 'node:test'
import assert from 'node:assert/strict'
import { loadModule, tick } from './load-module.mjs'

async function fixture({ request } = {}) {
  const { AsyncQueue, SteeringChannel, SteeringClosedError } = await loadModule('src/main/providers/steering.ts')
  const processes = [], requests = []
  let alive = 0
  class Rpc {
    events = new AsyncQueue()
    closed = false
    constructor(_bin, _env, _cwd, overrides = []) { this.overrides = overrides; processes.push(this) }
    async request(method, args) {
      requests.push({ method, args })
      if (request) await request(method, args, this)
      if (method === 'account/read') return { account: { type: 'chatgpt' } }
      if (method.startsWith('thread/')) return { thread: { id: args.threadId ?? 'saved-thread' } }
      if (method === 'turn/start') return { turn: { id: 'turn' } }
      return {}
    }
    notify() {}
    emit(method, params) {
      const event = { method, params: { threadId: 'saved-thread', turnId: 'turn', ...params } }
      this.onNotification?.(event)
      this.events.push(event)
    }
    get isClosed() { return this.closed }
    close() { this.closed = true; this.events.end() }
  }
  const { codexProvider } = await loadModule('src/main/providers/codex.ts', {
    './steering': { SteeringClosedError }, './codex-rpc': { CodexRpc: Rpc }, '../auth': { codexBinary: () => 'codex' },
    '../config': { cfg: () => ({ providers: { codex: {} }, timezone: 'UTC' }) }
  })
  const start = async (patch = {}) => {
    const steering = new SteeringChannel(), abort = new AbortController(), seen = []
    const done = (async () => {
      for await (const event of codexProvider.run({ runId: 'chat', prompt: 'help', cwd: '/tmp', context: '', env: {}, mcpServers: {},
        gate: async () => ({ allow: true }), signal: abort.signal, steering, alive: () => alive++, standalone: true, ...patch })) seen.push(event)
      return seen
    })()
    void done.catch(() => {})
    await tick()
    return { rpc: processes.at(-1), steering, abort, seen, done }
  }
  return { start, requests, processes, SteeringClosedError, discard: id => codexProvider.discard(id), alive: () => alive }
}
const answer = (rpc, text = 'Which file?', phase = 'final_answer') => rpc.emit('item/completed', { item: { id: 'answer', type: 'agentMessage', text, phase } })
const completed = rpc => rpc.emit('turn/completed', { turn: { id: 'turn', status: 'completed' } })
const clock = t => t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: Date.UTC(2026, 10, 14) })

test('only a final Codex reply starts the ten-minute cutoff; closing preserves the answer and resumable session', async t => {
  clock(t)
  const f = await fixture(), run = await f.start()
  t.mock.timers.tick(11 * 60000); await tick()
  assert.equal(run.rpc.closed, false, 'no timeout before a reply')
  answer(run.rpc, 'Still checking.', 'commentary'); await tick()
  t.mock.timers.tick(10 * 60000); await tick()
  assert.equal(run.rpc.closed, false, 'progress text is not a finished reply')
  t.mock.timers.tick(17000)
  answer(run.rpc); await tick()
  t.mock.timers.tick(10 * 60000 - 1); await tick()
  assert.equal(run.rpc.closed, false)
  t.mock.timers.tick(1)
  const events = await run.done
  assert.equal(run.rpc.closed, true)
  assert.deepEqual(events.filter(e => e.type === 'result'), [{ type: 'result', text: 'Which file?', isError: false }])
  assert.equal(run.steering.isClosed, true)
  assert.ok(f.alive() > 0, 'idle waiting is not mistaken for a stalled task and retried')
  const next = await f.start({ resume: events.find(e => e.type === 'session').sessionId })
  assert.equal(f.requests.find(r => r.method === 'thread/resume').args.threadId, 'saved-thread')
  completed(next.rpc); await next.done
})

test('a follow-up cancels the old cutoff and the next reply gets its own ten minutes', async t => {
  clock(t)
  const f = await fixture(), run = await f.start()
  answer(run.rpc); await tick()
  t.mock.timers.tick(9 * 60000)
  await run.steering.send('Use app.ts')
  t.mock.timers.tick(11 * 60000); await tick()
  assert.equal(run.rpc.closed, false)
  assert.equal(f.requests.some(r => r.method === 'turn/steer'), true)
  answer(run.rpc, 'Done.'); await tick()
  t.mock.timers.tick(10 * 60000)
  assert.equal((await run.done).find(e => e.type === 'result').text, 'Done.')
})

test('only a definitive no-active-turn rejection permits a new turn', async () => {
  let error = 'no active turn to steer (-32600)'
  const f = await fixture({ request(method) { if (method === 'turn/steer') throw new Error(error) } })
  const run = await f.start({ keepWarm: false })
  await assert.rejects(run.steering.send('late follow-up'), f.SteeringClosedError)
  error = 'Codex turn/steer timed out; delivery is unknown'
  await assert.rejects(run.steering.send('ambiguous follow-up'), err => err.message === error && !(err instanceof f.SteeringClosedError))
  completed(run.rpc)
  await run.done
})

test('work after a reply cancels the cutoff; child-thread chatter cannot extend idle time', async t => {
  clock(t)
  const f = await fixture(), run = await f.start()
  answer(run.rpc); await tick()
  run.rpc.emit('item/started', { item: { id: 'tool', type: 'commandExecution', command: 'build' } }); await tick()
  t.mock.timers.tick(11 * 60000); await tick()
  assert.equal(run.rpc.closed, false)
  run.rpc.emit('item/completed', { item: { id: 'tool', type: 'commandExecution', exitCode: 0 } })
  answer(run.rpc, 'Built.'); await tick()
  t.mock.timers.tick(9 * 60000)
  run.rpc.emit('item/started', { threadId: 'child-thread', item: { type: 'commandExecution' } }); await tick()
  t.mock.timers.tick(60000)
  assert.equal((await run.done).find(e => e.type === 'result').text, 'Built.')
})

test('completed replies stay warm for ten minutes; restricted background jobs keep their existing limits', async t => {
  clock(t)
  const f = await fixture(), normal = await f.start()
  answer(normal.rpc); completed(normal.rpc)
  await normal.done
  assert.equal(normal.rpc.closed, false)
  t.mock.timers.tick(10 * 60000 - 1)
  assert.equal(normal.rpc.closed, false)
  t.mock.timers.tick(1)
  assert.equal(normal.rpc.closed, true)
  const background = await f.start({ harnessOnly: true, standalone: false })
  answer(background.rpc); await tick()
  t.mock.timers.tick(11 * 60000); await tick()
  assert.equal(background.rpc.closed, false)
  completed(background.rpc); await background.done
  assert.equal(background.rpc.closed,true)
})

test('a follow-up reuses the same process, cancels idle retirement while working, and resets the reply window', async t => {
  clock(t)
  const f=await fixture(),first=await f.start({standalone:true,defaultsResolved:true})
  answer(first.rpc,'one');completed(first.rpc);await first.done
  t.mock.timers.tick(9*60000)
  const second=await f.start({standalone:true,defaultsResolved:true,resume:'saved-thread',prompt:'two'})
  assert.equal(second.rpc,first.rpc);assert.equal(f.processes.length,1)
  assert.equal(f.requests.filter(r=>r.method==='initialize').length,1)
  assert.equal(f.requests.filter(r=>r.method==='thread/resume').length,0,'a warm follow-up uses its loaded thread instead of reloading rollout storage')
  t.mock.timers.tick(11*60000);await tick()
  assert.equal(second.rpc.closed,false,'work is not governed by the reply-idle clock')
  answer(second.rpc,'two');completed(second.rpc);await second.done
  t.mock.timers.tick(10*60000-1);assert.equal(second.rpc.closed,false)
  t.mock.timers.tick(1);assert.equal(second.rpc.closed,true)
  const next=await f.start({standalone:true,defaultsResolved:true,resume:'saved-thread'})
  assert.notEqual(next.rpc,second.rpc)
  assert.equal(f.requests.filter(r=>r.method==='thread/resume').at(-1).args.threadId,'saved-thread')
  completed(next.rpc);await next.done;f.discard('saved-thread')
})

test('STOP closes a parked process; standalone turns preserve the ordinary Codex profile and exact prompt', async t => {
  clock(t)
  const f=await fixture(),run=await f.start({standalone:true,defaultsResolved:true,prompt:'edit this code; no extra instructions'})
  const thread=f.requests.find(r=>r.method==='thread/start').args
  assert.equal(Object.hasOwn(thread,'baseInstructions'),false)
  assert.equal(Object.hasOwn(thread,'config'),false)
  assert.equal(thread.approvalPolicy,'never');assert.equal(thread.sandbox,'danger-full-access')
  assert.equal(f.requests.find(r=>r.method==='turn/start').args.input[0].text,'edit this code; no extra instructions')
  completed(run.rpc);await run.done
  assert.equal(run.rpc.closed,false)
  f.discard('saved-thread');assert.equal(run.rpc.closed,true)
})

test('changed run capabilities and explicitly one-off turns never reuse an incompatible parked process', async t => {
  clock(t)
  const f=await fixture(),first=await f.start({env:{CAPABILITY:'old'}})
  completed(first.rpc);await first.done
  const second=await f.start({resume:'saved-thread',env:{CAPABILITY:'new'},keepWarm:false})
  assert.notEqual(second.rpc,first.rpc);assert.equal(first.rpc.closed,true)
  completed(second.rpc);await second.done
  assert.equal(second.rpc.closed,true)
})

test('Jarvis using the Codex model has the separate thirty-minute idle window', async t => {
  clock(t)
  const f=await fixture(),run=await f.start({standalone:false})
  answer(run.rpc,'Jarvis reply');completed(run.rpc);await run.done
  t.mock.timers.tick(10*60000)
  assert.equal(run.rpc.closed,false)
  t.mock.timers.tick(20*60000-1)
  assert.equal(run.rpc.closed,false)
  t.mock.timers.tick(1)
  assert.equal(run.rpc.closed,true)
})

test('CODE and Jarvis keep independent processes, profiles, and ten/thirty-minute deadlines', async t => {
  clock(t)
  const f=await fixture(),code=await f.start({standalone:true})
  answer(code.rpc,'Code reply');completed(code.rpc);await code.done
  const jarvis=await f.start({standalone:false,resume:'jarvis-thread'})
  jarvis.rpc.emit('item/completed',{threadId:'jarvis-thread',item:{id:'answer',type:'agentMessage',text:'Jarvis reply',phase:'final_answer'}})
  jarvis.rpc.emit('turn/completed',{threadId:'jarvis-thread',turn:{id:'turn',status:'completed'}})
  await jarvis.done
  assert.notEqual(code.rpc,jarvis.rpc)
  assert.deepEqual(code.rpc.overrides,[])
  assert.deepEqual(jarvis.rpc.overrides,[])
  const codeConfig=f.requests.find(r=>r.method==='thread/start').args
  const jarvisConfig=f.requests.find(r=>r.method==='thread/resume').args
  assert.match(codeConfig.developerInstructions,/Apply this workflow only to substantive coding or repository work/)
  assert.match(codeConfig.developerInstructions,/Before editing, identify the repository context/)
  assert.match(codeConfig.developerInstructions,/Keep secrets, credentials, transcripts, and personal memory out of commits and PRs/)
  assert.equal(Object.hasOwn(codeConfig,'baseInstructions'),false)
  assert.equal(Object.hasOwn(codeConfig,'config'),false)
  assert.equal(typeof jarvisConfig.baseInstructions,'string')
  assert.equal(Object.hasOwn(jarvisConfig,'config'),true)
  t.mock.timers.tick(10*60000)
  assert.equal(code.rpc.closed,true)
  assert.equal(jarvis.rpc.closed,false)
  t.mock.timers.tick(20*60000)
  assert.equal(jarvis.rpc.closed,true)
})

test('a missing saved CODE thread recovers before turn/start and emits the replacement id', async t => {
  clock(t)
  const f=await fixture({request:async(method)=>{if(method==='thread/resume')throw new Error('no rollout found for thread id missing-thread (-32600)')}})
  const run=await f.start({resume:'missing-thread'})
  assert.deepEqual(f.requests.filter(r=>r.method.startsWith('thread/')).map(r=>r.method),['thread/resume','thread/start'])
  assert.equal(f.requests.filter(r=>r.method==='turn/start').length,1)
  assert.equal(run.seen.find(e=>e.type==='session').sessionId,'saved-thread')
  assert.match(run.seen.find(e=>e.type==='system'&&e.data.recovery).data.recovery,/fresh CODE session/)
  completed(run.rpc);await run.done;f.discard('saved-thread')
})

test('storage errors after work starts never start a replacement turn',async t=>{
  clock(t)
  const f=await fixture(),run=await f.start({resume:'saved-thread'})
  run.rpc.emit('item/started',{item:{id:'write',type:'fileChange',changes:[]}})
  run.rpc.events.end(new Error('failed to record rollout items: thread saved-thread not found'))
  await assert.rejects(run.done,/failed to record rollout/)
  assert.equal(f.requests.filter(r=>r.method==='turn/start').length,1)
  assert.equal(f.requests.some(r=>r.method==='thread/start'),false)
})

test('missing-thread recovery does not mask unrelated failures or turn an explicit fork into a new session',async()=>{
  for(const patch of [{standalone:true,resume:'old',error:'subscription unavailable'},{standalone:true,resume:'old',fork:true,error:'thread old not found'},{standalone:false,resume:'old',error:'thread old not found'}]){
    const f=await fixture({request:async(method)=>{if(method==='thread/resume'||method==='thread/fork')throw new Error(patch.error)}})
    const run=await f.start(patch)
    await assert.rejects(run.done,new RegExp(patch.error))
    assert.equal(f.requests.some(r=>r.method==='thread/start'),false)
    assert.equal(f.requests.some(r=>r.method==='turn/start'),false)
  }
})
