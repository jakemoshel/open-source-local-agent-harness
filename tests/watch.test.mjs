import test from 'node:test'
import assert from 'node:assert/strict'
import { loadModule } from './load-module.mjs'

async function checker(mocks = {}) {
  return loadModule('src/main/watch.ts', {
    './ops': { invoke: async () => [] },
    './config': { files: { mcp: { value: { mcpServers: { inbox: { url: 'https://inbox.example/mcp' } } } } } },
    './network-policy': { assertPublicUrl: async () => {} },
    './granola-mcp': { openReadOnlyMcp() { throw new Error('Unexpected MCP call') } }, ...mocks
  })
}
const condition = patch => ({ source: 'url', url: 'https://example.com/date', match: { operator: 'contains', value: 'Flight 16: November' }, ...patch })

test('watch predicates require the actual selected field, with false/empty values kept distinct', async () => {
  const { matchesWatch } = await checker()
  assert.equal(matchesWatch({messages:[]},condition({path:'messages',match:{operator:'nonempty'}})),false)
  assert.equal(matchesWatch({messages:[{from:'Sarah'}]},condition({path:'messages',match:{operator:'nonempty'}})),true)
  assert.equal(matchesWatch({},condition({path:'constructor',match:{operator:'nonempty'}})),false)
  assert.equal(matchesWatch({ready:false},condition({path:'ready',match:{operator:'equals',value:false}})),true)
  assert.equal(matchesWatch({ready:'false'},condition({path:'ready',match:{operator:'equals',value:false}})),false)
})

test('URL watches follow validated redirects, reject HTTP errors and cap bodies', async t => {
  const checked=[]
  const m=await checker({'./network-policy':{assertPublicUrl:async url=>{checked.push(url);if(url.includes('127.0.0.1'))throw new Error('Private network blocked')}}})
  t.mock.method(globalThis,'fetch',async url=>url.endsWith('/date')?new Response(null,{status:302,headers:{location:'/announcement'}}):new Response('Flight 16: November 20'))
  assert.equal((await m.checkWatch(condition(),new AbortController().signal)).matched,true)
  assert.deepEqual(checked,['https://example.com/date','https://example.com/announcement'])
  globalThis.fetch=async()=>new Response(null,{status:302,headers:{location:'http://127.0.0.1/private'}})
  await assert.rejects(m.checkWatch(condition(),new AbortController().signal),/Private network/)
  globalThis.fetch=async()=>new Response('offline',{status:503})
  await assert.rejects(m.checkWatch(condition(),new AbortController().signal),/HTTP 503/)
  globalThis.fetch=async()=>new Response('x'.repeat(1_000_001))
  await assert.rejects(m.checkWatch(condition(),new AbortController().signal),/exceeds 1 MB/)
})

test('inbox and calendar watches check a read-only source without model prompts and always close MCP', async () => {
  const calls=[];let closed=0
  const m=await checker({
    './ops':{invoke:async(...args)=>{calls.push(args);return [{title:'appointment'}]}},
    './granola-mcp':{openReadOnlyMcp:async()=>({call:async(...args)=>{calls.push(args);return {messages:[{from:'Sarah',text:'yes'}]}},close(){closed++}})}
  })
  const inbox={source:'mcp',server:'inbox',tool:'search',args:{query:'from:sarah after:2026-11-14'},path:'messages',match:{operator:'nonempty'}}
  assert.equal((await m.checkWatch(inbox,new AbortController().signal)).matched,true)
  assert.equal(closed,1);assert.deepEqual(calls[0],['search',inbox.args])
  assert.equal((await m.checkWatch({source:'op',op:'calendar_events',args:{start:'2026-11-14T00:00:00Z',end:'2026-11-15T00:00:00Z'},match:{operator:'nonempty'}},new AbortController().signal)).matched,true)
  await assert.rejects(m.checkWatch({source:'op',op:'gateways_send',match:{operator:'nonempty'}},new AbortController().signal),/read-only/)
})

test('MCP watch connections refuse unannotated or destructive tools and never enqueue a model turn',async()=>{
  let annotations={},calls=0,prompts=0,options
  const m=await loadModule('src/main/granola-mcp.ts',{
    './auth':{claudeBinary:()=>'/fake/claude'},'./env':{agentEnv:()=>({})},
    '@anthropic-ai/claude-agent-sdk':{query:input=>{options=input;return {initializationResult:async()=>{},mcpServerStatus:async()=>[{name:'inbox',status:'connected',tools:[{name:'search',annotations}]}],request:async()=>{calls++;return {response:{messages:[]}}},close(){}}}}
  })
  const abort=new AbortController(),client=await m.openReadOnlyMcp('inbox',{url:'https://inbox.example/mcp'},abort.signal)
  const iterator=options.prompt[Symbol.asyncIterator]()
  void iterator.next().then(()=>prompts++)
  await assert.rejects(client.call('search',{}),/read-only/)
  annotations={readOnly:true,destructive:true}
  await assert.rejects(client.call('search',{}),/read-only/)
  annotations={readOnly:true}
  await client.call('search',{})
  assert.equal(calls,1);assert.equal(prompts,0)
  abort.abort();client.close()
})
