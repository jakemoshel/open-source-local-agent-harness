process.env.JARVIS_OWNER_PHONE ??= '+15551234567'
process.env.JARVIS_OWNER_SLACK ??= 'U0123ABCD'
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadModule, deferred } from './load-module.mjs'

async function fixture() {
  const catalog=deferred(),values=new Map()
  const db={getRun:id=>id==='chat-run' ? {trigger:'imessage',triggerRef:'any;-;+15551234567:message-id'} : null,audit(){},kvGet:k=>values.get(k),kvSet:(k,v)=>values.set(k,v)}
  const config=await loadModule('src/main/config.ts',{'./db':db})
  const schedules={value:{schedules:[]},write(v){this.value=v}}
  const accountability=await loadModule('src/main/accountability.ts',{'./db':db})
  const {scheduleOps}=await loadModule('src/main/ops/schedule-ops.ts',{
    '../config':{...config,cfg:()=>({defaultProvider:'claude'}),files:{schedules}},'../db':db,
    '../scheduler':{fireSchedule(){},lastFired(){},scheduleError:()=>null,upcoming:()=>[],writesMemory:()=>false},
    '../models':{listModels:()=>catalog.promise}, '../accountability':accountability
  })
  const upsert=(args, ctx={actor:'user'})=>scheduleOps.schedules_upsert.handler(scheduleOps.schedules_upsert.input.parse(args),ctx)
  return {schedules,catalog,upsert,scheduleOps,values}
}
const job={id:'a',name:'A',cron:'0 8 * * *',prompt:'check market',enabled:true}
for(const mutation of ['delete','create','edit'])test(`model discovery cannot overwrite a concurrent schedule ${mutation}`,async()=>{
  const f=await fixture();f.schedules.value.schedules=[job]
  const edit=f.upsert({id:'a',effort:'low'})
  if(mutation==='delete')f.scheduleOps.schedules_delete.handler({id:'a'},{actor:'user'})
  if(mutation==='create')await f.upsert({...job,id:'b'})
  if(mutation==='edit')await f.upsert({id:'a',prompt:'newer prompt'})
  const expected=structuredClone(f.schedules.value)
  f.catalog.resolve({live:true,models:[{id:'sonnet',efforts:['low']}]})
  await assert.rejects(edit,/Schedules changed/)
  assert.deepEqual(f.schedules.value,expected)
})

test('watch defaults and schema fields survive persistence, with a reason and known end',async()=>{
  const f=await fixture()
  const condition={source:'url',url:'https://example.com',match:{operator:'contains',value:'announced'}}
  const s=await f.upsert({id:'watch',name:'Launch date',kind:'watch',prompt:'Tell me the date',condition,expiresAt:'2099-01-01T00:00:00Z',windowMinutes:5,wakingHoursOnly:true})
  assert.equal(s.cron,'0 * * * *');assert.deepEqual(s.condition,condition)
  assert.equal(f.scheduleOps.schedules_list.handler()[0].outcomeNote,'Launch date; expires 2099-01-01T00:00:00Z')
  await assert.rejects(f.upsert({id:'watch',condition:undefined,runAt:'2099-01-01T00:00:00Z'}),/watch needs condition and cron/)
  await assert.rejects(f.upsert({id:'bad',name:'Bad',kind:'watch',prompt:'x'}),/watch needs condition/)
})

test('reminders use literal text and loops need no prompt; invalid variants are rejected',async()=>{
  const f=await fixture()
  const reminder=await f.upsert({id:'r',name:'Dentist',kind:'reminder',prompt:'leave for the dentist',runAt:'2099-01-01T14:55:00Z'})
  assert.equal(f.scheduleOps.scheduled_message.handler({id:reminder.id}),'leave for the dentist')
  await assert.rejects(f.upsert({id:'bad',name:'Bad',kind:'reminder',prompt:'leave'}),/reminder needs runAt/)
})

test('loop creation needs no prompt or cron and prevents a second active loop', async () => {
  const f=await fixture()
  f.values.set('accountability:tasks',[{id:'task',title:'deck',createdAt:1}])
  const loop={startsAt:'2099-01-01T20:00:00Z',endsAt:'2099-01-01T23:00:00Z',cadenceMinutes:60}
  const saved=await f.upsert({id:'loop',name:'Tonight',kind:'loop',loop})
  assert.equal(saved.prompt,'');assert.equal(saved.cron,'')
  assert.deepEqual(f.values.get('accountability:loop').taskIds,['task'])
  await assert.rejects(f.upsert({id:'other-loop',name:'Other',kind:'loop',loop}),/already open/)
  assert.equal(f.schedules.value.schedules.length,1)
})

test('new iMessage reminders explicitly deliver to the authenticated originating chat', async () => {
  const f=await fixture()
  const ctx={actor:'agent',runId:'chat-run'}
  const args={name:'Circle back',kind:'reminder',prompt:'Ready?',runAt:'2099-01-01T14:55:00Z'}
  const saved=await f.upsert(args,ctx)
  assert.deepEqual(saved.deliver,{gateway:'imessage',target:'any;-;+15551234567'})
  assert.deepEqual(f.schedules.value.schedules[0].deliver,saved.deliver)
  const explicit={gateway:'slack',target:'test-channel'}
  await assert.rejects(f.upsert({...args,deliver:explicit},ctx), /automatically only to the owner/)
  assert.deepEqual((await f.upsert({...args,deliver:explicit},{actor:'user'})).deliver,explicit)
  assert.equal((await f.upsert({...args,deliver:null},ctx)).deliver,undefined)
})
