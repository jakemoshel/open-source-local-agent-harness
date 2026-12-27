import test from 'node:test'
import assert from 'node:assert/strict'
import { loadModule, deferred, tick } from './load-module.mjs'

async function setup({ live = true, catalog, run } = {}) {
  const calls = [], replies = [], discarded = []
  const cli = await loadModule('src/main/code-cli.ts', {
    'node:os': { homedir: () => '/Users/tester' },
    './env': { agentEnv: (extra, options) => ({ ...extra, CODEX_HOME: '/Users/tester/.codex', withEnvFile: String(options.withEnvFile) }) },
    './models': { listModels: () => catalog?.promise ?? Promise.resolve({ live, detail: 'offline', models: [{ id: 'sol', latest: 'gpt-6.2-sol' }] }), pickModel: (_ref, models) => models[0].latest },
    './providers/codex': { codexProvider: { discard: id => discarded.push(id), async *run(o) {
      calls.push(o)
      if (run) { yield* run(o); return }
      yield { type: 'session', sessionId: o.resume ?? 'session-1' }
      yield { type: 'result', text: `answer: ${o.prompt}`, isError: false }
    } } }
  })
  return { cli, calls, replies, discarded, reply: async text => replies.push(text) }
}
const flush = async () => { for (let i=0;i<6;i++) await tick() }

test('CODE uses the persistent provider with the exact prompt and ordinary full-access profile', async () => {
  const f=await setup(),saved=[]
  f.cli.startCodeCli({prompt:'edit this; do not append anything',cwd:'/repo',conversationKey:'chat',reply:f.reply,onSession:id=>saved.push(id)})
  await flush()
  const o=f.calls[0]
  assert.equal(o.prompt,'edit this; do not append anything');assert.equal(o.cwd,'/repo')
  assert.equal(o.model,'gpt-6.2-sol');assert.equal(o.effort,'medium');assert.equal(o.standalone,true);assert.equal(o.defaultsResolved,true)
  assert.equal(o.context,'');assert.deepEqual(o.mcpServers,{})
  assert.equal(o.env.withEnvFile,'false');assert.equal(o.env.CODEX_HOME,'/Users/tester/.codex')
  assert.equal(o.env.JARVIS_CODE_MODE,'1')
  assert.deepEqual(saved,['session-1'])
  assert.deepEqual(f.replies,['Codex CLI replied (gpt-6.2-sol).\n\nanswer: edit this; do not append anything'])
  assert.equal(f.cli.isCodeCliRunning('chat'),false,'the reply is delivered while the provider keeps its process warm')
  f.cli.startCodeCli({prompt:'follow up',conversationKey:'chat',reply:f.reply});await flush()
  assert.equal(f.calls[1].resume,'session-1')
  assert.equal(f.cli.stopCodeCli('chat'),1);assert.deepEqual(f.discarded,['session-1'])
})

test('follow-ups steer the active CODE turn, including during startup', async () => {
  const received = [], finish = deferred()
  const f = await setup({ run: async function*(o) {
    o.steering.register(async text => { received.push(text) })
    await finish.promise
    yield { type: 'result', text: 'done', isError: false }
  } })
  const send = prompt => f.cli.startCodeCli({ prompt, conversationKey: 'chat', reply: f.reply })
  send('start')
  send('before provider startup')
  await flush()
  send('during the turn')
  await flush()
  assert.deepEqual(received, ['before provider startup', 'during the turn'])
  finish.resolve()
  await flush()
  assert.equal(f.calls.length, 1)
  assert.equal(f.replies.length, 1)
})

test('follow-ups retain FIFO order through work and reply delivery',async()=>{
  const work=deferred(),delivering=deferred()
  const f=await setup({run:async function*(o){yield {type:'session',sessionId:'session-1'};if(o.prompt==='one')await work.promise;await o.steering.close();yield {type:'result',text:o.prompt,isError:false}}})
  f.cli.startCodeCli({prompt:'one',conversationKey:'chat',reply:()=>delivering.promise});await flush()
  f.cli.startCodeCli({prompt:'two',conversationKey:'chat',reply:f.reply})
  work.resolve();await flush()
  f.cli.startCodeCli({prompt:'three',conversationKey:'chat',reply:f.reply})
  assert.equal(f.calls.length,1)
  delivering.resolve();await flush()
  assert.deepEqual(f.calls.map(o=>o.prompt),['one','two','three'])
  assert.equal(f.calls[1].resume,'session-1');assert.equal(f.calls[2].resume,'session-1')
})

test('STOP interrupts active work, drops old queued prompts, and a later prompt still starts',async()=>{
  const f=await setup({run:async function*(o){yield {type:'session',sessionId:'session-1'};if(o.prompt==='running'){yield {type:'text',text:'partial'};await new Promise(r=>o.signal.addEventListener('abort',r,{once:true}))}else yield {type:'result',text:'new answer',isError:false}}})
  f.cli.startCodeCli({prompt:'running',conversationKey:'chat',reply:f.reply});await flush()
  f.cli.startCodeCli({prompt:'old queued task',conversationKey:'chat',reply:f.reply})
  assert.equal(f.cli.stopCodeCli('chat'),3)
  assert.equal(f.cli.hasCodeCliSession('chat'),false,'STOP immediately leaves no active CODE session')
  f.cli.startCodeCli({prompt:'after stop',conversationKey:'chat',reply:f.reply});await flush()
  assert.equal(f.calls[0].signal.aborted,true)
  assert.deepEqual(f.calls.map(o=>o.prompt),['running','after stop'])
  assert.match(f.replies[0],/Codex CLI stopped\. Partial output:\n\npartial/)
})

test('a saved CLI session resumes after a restart without replacing its id',async()=>{
  const f=await setup()
  f.cli.startCodeCli({prompt:'resume',conversationKey:'chat',resumeSession:'saved-thread',reply:f.reply});await flush()
  assert.equal(f.calls[0].resume,'saved-thread')
  f.cli.stopCodeCli('chat');assert.deepEqual(f.discarded,['saved-thread'])
})

test('an unavailable model catalog never launches a model; STOP can cancel a pending lookup',async()=>{
  const f=await setup({live:false})
  f.cli.startCodeCli({prompt:'task',conversationKey:'chat',reply:f.reply});await flush()
  assert.equal(f.calls.length,0);assert.match(f.replies[0],/Could not verify the latest/)
  const catalog=deferred(),g=await setup({catalog})
  g.cli.startCodeCli({prompt:'task',conversationKey:'chat',reply:g.reply})
  g.cli.stopCodeCli('chat');await flush()
  assert.equal(g.cli.isCodeCliRunning('chat'),false)
  assert.match(g.replies[0],/stopped/)
  catalog.resolve({live:true,models:[{id:'sol',latest:'gpt-6.2-sol'}]});await flush()
  assert.equal(g.calls.length,0)
})

test('provider errors are delivered and failed message delivery does not wedge the next prompt',async()=>{
  const f=await setup({run:async function*(o){if(o.prompt==='bad')throw new Error('subscription unavailable');yield {type:'result',text:'ok',isError:false}}})
  f.cli.startCodeCli({prompt:'bad',conversationKey:'chat',reply:f.reply});await flush()
  assert.match(f.replies[0],/subscription unavailable/)
  f.cli.startCodeCli({prompt:'lost reply',conversationKey:'chat',reply:async()=>{throw new Error('offline')}})
  f.cli.startCodeCli({prompt:'next',conversationKey:'chat',reply:f.reply});await flush()
  assert.equal(f.calls.at(-1).prompt,'next')
})

test('a recovered CODE session is persisted and queued prompts ignore an obsolete saved id',async()=>{
  const saved=[]
  const f=await setup({run:async function*(o){
    yield {type:'system',data:{recovery:'The saved CODE session was unavailable; started a fresh CODE session for this message.'}}
    yield {type:'session',sessionId:'replacement'}
    yield {type:'result',text:'done',isError:false}
  }})
  f.cli.startCodeCli({prompt:'first',conversationKey:'chat',resumeSession:'missing',reply:f.reply,onSession:id=>saved.push(id)})
  f.cli.startCodeCli({prompt:'second',conversationKey:'chat',resumeSession:'missing',reply:f.reply})
  await flush()
  assert.deepEqual(saved,['replacement'])
  assert.equal(f.calls[1].resume,'replacement')
  assert.match(f.replies[0],/fresh CODE session/)
})

test('the reported rollout-recording failure preserves partial work and is never replayed automatically',async()=>{
  const f=await setup({run:async function*(o){
    yield {type:'session',sessionId:o.resume??'original'}
    yield {type:'tool_call',id:'write',name:'apply_patch',input:{}}
    yield {type:'text',text:'Updated the file.'}
    yield {type:'result',text:'',isError:true,error:'failed to record rollout items: thread 01a1d793-1bb1-7132-817b-5cb637af2e81 not found'}
  }})
  f.cli.startCodeCli({prompt:'fix the file',conversationKey:'chat',reply:f.reply});await flush()
  assert.equal(f.calls.length,1)
  assert.match(f.replies[0],/did not replay the task/)
  assert.match(f.replies[0],/CONTINUE/)
  assert.match(f.replies[0],/Updated the file/)
  assert.equal(f.cli.hasCodeCliSession('chat'),true)
})
