import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadModule } from './load-module.mjs'

test('enrichment preserves real archived transcript and metadata, and never resurrects deleted folders', async () => {
  const root=mkdtempSync(join(tmpdir(),'jarvis-enrichment-store-'))
  try {
    const store=await loadModule('src/main/meetings.ts',{
      './config':{cfg:()=>({timezone:'America/New_York'})},
      './memory':{memoriesDir:()=>root,writeAtomic:(p,c)=>writeFileSync(p,c,{mode:0o600})},
      './meeting-locations':{legacyMeetingsRoot:()=>null}
    })
    const worker=await loadModule('src/main/meeting-enrichment.ts',{
      './config':{cfg:()=>({gateways:{slack:{enabled:true,meetingChannels:['C1']}}})},
      './db':{kvGet:()=>null,kvSet:()=>{},audit:()=>{}},
      './meetings':store,
      './runs':{startRun:()=>{},waitForRun:()=>{}}
    })
    const url='https://notes.granola.ai/d/1234abcd-0000-4000-8000-0123456789ab'
    const input={id:'slack:C1:1',title:'exact title',date:'2026-10-15',attendees:['Alex'],summary:`<${url}|Meeting>\nSlack preview.`,transcript:'Alex: the actual transcript.\n'}
    const first=store.archiveMeeting(input)
    worker.enrichMeetingNotes(input.id,url,'# exact title\n\n# Decisions\n\n- '+'Exact source notes. '.repeat(10))
    const saved=store.readMeeting(input.id)
    assert.equal(saved.transcript,input.transcript)
    assert.equal(saved.title,input.title)
    assert.equal(saved.date,input.date)
    assert.deepEqual(saved.attendees,input.attendees)
    assert.ok(saved.summary.startsWith(input.summary))
    assert.ok(saved.summary.includes('Exact source notes.'))
    rmSync(first.path,{recursive:true,force:true})
    assert.throws(()=>worker.enrichMeetingNotes(input.id,url,'# exact title\n\n'+'Still not authorization to recreate. '.repeat(8)),/No archived meeting/)
    assert.equal(existsSync(first.path),false)
    assert.equal(store.listMeetings().length,0)
  } finally {rmSync(root,{recursive:true,force:true})}
})

const link=n=>`https://notes.granola.ai/d/${String(n).padStart(8,'0')}-0000-4000-8000-0123456789ab`
const full='# Call\n\n'+'Exact source notes. '.repeat(10)
const note=(n,extra={})=>({id:`slack:C1:${n}`,title:`Call ${n}`,date:`2026-10-${String(n).padStart(2,'0')}`,summary:`<${link(n)}|Call>`,...extra})

/** A real archive on disk; `boot()` starts a fresh app process over the same files and stored retry state. */
async function fixture(t) {
  const base=mkdtempSync(join(tmpdir(),'jarvis-enrichment-queue-'))
  t.after(()=>rmSync(base,{recursive:true,force:true}))
  const env={root:join(base,'a'),kv:new Map(),started:[],settle:null,reads:0,legacy:null,slack:{enabled:true,meetingChannels:['C1']}}
  mkdirSync(env.root)
  env.boot=async()=>{
    const store=await loadModule('src/main/meetings.ts',{
      './config':{cfg:()=>({timezone:'America/New_York'})},
      './memory':{memoriesDir:()=>env.root,writeAtomic:(p,c)=>writeFileSync(p,c,{mode:0o600})},
      './meeting-locations':{legacyMeetingsRoot:()=>env.legacy}
    })
    const worker=await loadModule('src/main/meeting-enrichment.ts',{
      './config':{cfg:()=>({gateways:{slack:env.slack}})},
      './db':{kvGet:k=>env.kv.get(k)??null,kvSet:(k,v)=>v==null?env.kv.delete(k):env.kv.set(k,v),audit:()=>{}},
      './meetings':{...store,walkMeetings:function*(){env.reads++;yield* store.walkMeetings()},readMeetingNotes:(...a)=>{env.reads++;return store.readMeetingNotes(...a)}},
      './runs':{startRun:x=>{env.started.push(x.triggerRef);return{id:'r'}},waitForRun:()=>new Promise((resolve,reject)=>{env.settle={resolve,reject}})}
    })
    return{store,worker}
  }
  return env
}
const settled=()=>new Promise(r=>setImmediate(r))

test('a settled or backed-off archive costs the minute check no file reads',async t=>{
  const env=await fixture(t),{store,worker}=await env.boot()
  store.archiveMeeting(note(1));store.archiveMeeting(note(2))
  worker.enrichMeetingNotes('slack:C1:1',link(1),full)
  await worker.scanPendingMeetings()
  const now=Date.now()
  env.kv.set(`meetings:enrichment:slack:C1:2:${link(2)}`,{failures:4,nextAt:now+3600_000})
  env.reads=0
  for(let i=0;i<5;i++)worker.checkMeetingEnrichment(now)
  assert.equal(env.reads,0)
  assert.deepEqual(env.started,[])
  worker.checkMeetingEnrichment(now+3600_001)
  assert.deepEqual(env.started,['slack:C1:2'])
})

test('a meeting archived while running is queued without a rescan, newest first',async t=>{
  const env=await fixture(t),{store,worker}=await env.boot()
  await worker.scanPendingMeetings()
  for(const n of [3,9,5])store.archiveMeeting(note(n))
  worker.checkMeetingEnrichment()
  assert.deepEqual(env.started,['slack:C1:9'])
})

test('an edited share link is queued at once, ignoring the old link\'s backoff',async t=>{
  const env=await fixture(t),{store,worker}=await env.boot(),now=Date.now()
  store.archiveMeeting(note(1))
  env.kv.set(`meetings:enrichment:slack:C1:1:${link(1)}`,{failures:4,nextAt:now+3600_000})
  worker.checkMeetingEnrichment(now)
  assert.deepEqual(env.started,[])
  store.archiveMeeting(note(1,{summary:`<${link(7)}|Call>`}))
  worker.checkMeetingEnrichment(now)
  assert.deepEqual(env.started,['slack:C1:1'])
})

test('a dropped connection retries after its backoff, and a restart mid-run retries after its lease',async t=>{
  const env=await fixture(t)
  let {store,worker}=await env.boot()
  const now=Date.now()
  store.archiveMeeting(note(1))
  worker.checkMeetingEnrichment(now)
  env.settle.reject(new Error('ECONNRESET'));await settled()
  worker.checkMeetingEnrichment(now)
  assert.equal(env.started.length,1)
  worker.checkMeetingEnrichment(now+2*60_000)
  assert.equal(env.started.length,2)
  ;({worker}=await env.boot())
  await worker.scanPendingMeetings()
  worker.checkMeetingEnrichment(now+3*60_000)
  assert.equal(env.started.length,2,'the crash lease still holds')
  worker.checkMeetingEnrichment(now+18*60_000)
  assert.equal(env.started.length,3)
})

test('files completed, deleted or added outside the app are honoured',async t=>{
  const env=await fixture(t),{store,worker}=await env.boot()
  const done=store.archiveMeeting(note(9)),gone=store.archiveMeeting(note(8))
  writeFileSync(join(done.path,'summary.md'),`${note(9).summary}\n\n---\n\n## full notes from granola share page\nsource: ${link(9)}\n\n${full}\n`)
  rmSync(gone.path,{recursive:true})
  worker.checkMeetingEnrichment()
  assert.deepEqual(env.started,[])
  const other=await env.boot()
  other.store.archiveMeeting(note(7))
  await worker.scanPendingMeetings()
  worker.checkMeetingEnrichment()
  assert.deepEqual(env.started,['slack:C1:7'])
})

test('a meeting deleted during its run is dropped, not retried',async t=>{
  const env=await fixture(t),{store,worker}=await env.boot(),now=Date.now()
  const m=store.archiveMeeting(note(1))
  worker.checkMeetingEnrichment(now)
  rmSync(m.path,{recursive:true})
  env.settle.resolve({status:'failed'});await settled()
  worker.checkMeetingEnrichment(now+24*3600_000)
  assert.equal(env.started.length,1)
  assert.equal(env.kv.size,0)
})

test('a meeting archived while a scan is running is not lost',async t=>{
  const env=await fixture(t),{store,worker}=await env.boot()
  for(let n=1;n<=5;n++)store.archiveMeeting({...note(n),id:`granola-${n}`,summary:'Notes'})
  const scan=worker.scanPendingMeetings()
  store.archiveMeeting(note(1))
  await scan
  worker.checkMeetingEnrichment()
  assert.deepEqual(env.started,['slack:C1:1'])
})

test('the timer scans in the background at startup, after ten minutes, and when the archive folder or Slack setting changes',async t=>{
  t.mock.timers.enable({apis:['setInterval']})
  const env=await fixture(t),{worker}=await env.boot(),other=await env.boot()
  let clock=performance.now()
  t.mock.method(performance,'now',()=>clock)
  const flush=async()=>{for(let i=0;i<20;i++)await settled()}
  env.slack.enabled=false
  worker.startMeetingEnrichment();await flush()
  assert.equal(env.reads,0,'a disabled gateway never scans')
  env.slack.enabled=true
  t.mock.timers.tick(60_000);await flush()
  assert.equal(env.reads,1)
  other.store.archiveMeeting(note(1))
  t.mock.timers.tick(60_000);await flush()
  assert.deepEqual(env.started,[])
  clock+=10*60_000
  t.mock.timers.tick(60_000);await flush()
  assert.deepEqual(env.started,['slack:C1:1'])
  env.settle.resolve({status:'failed'});await flush()
  env.root+='-moved';mkdirSync(env.root)
  other.store.archiveMeeting(note(2))
  t.mock.timers.tick(60_000);await flush()
  assert.deepEqual(env.started,['slack:C1:1','slack:C1:2'])
  worker.stopMeetingEnrichment()
})

test('meetings in a removed legacy folder leave the queue even though their files remain',async t=>{
  const env=await fixture(t),current=env.root
  env.root+='-legacy';mkdirSync(env.root)
  const old=(await env.boot()).store.archiveMeeting(note(9))
  env.legacy=join(env.root,'meetings');env.root=current
  const {store,worker}=await env.boot()
  store.archiveMeeting(note(1))
  await worker.scanPendingMeetings()
  env.legacy=null
  await worker.scanPendingMeetings()
  assert.ok(existsSync(old.path))
  worker.checkMeetingEnrichment()
  assert.deepEqual(env.started,['slack:C1:1'])
})
