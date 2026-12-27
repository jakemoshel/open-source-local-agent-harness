import assert from 'node:assert/strict'
import test from 'node:test'
import { loadModule } from './load-module.mjs'
const load = () => loadModule('src/main/gateways/slack-meetings.ts')
const archive = rows => ({ allMeetingsRoot: () => '/archive', onMeetingArchived: () => {}, walkMeetings: () => rows().map(r => ({ path: r.id, ...r })) })
const url = 'https://notes.granola.ai/d/1234abcd-0000-4000-8000-0123456789ab'
const preview = `*<${url}?utm_source=slack&amp;utm_medium=slack|Discovery call>*\n_tl;dr by Granola: short preview._`

test('a Slack link preview is pending full-note retrieval, not complete meeting notes', async () => {
  const s = await load()
  assert.equal(typeof s.granolaShareUrl, 'function', 'archive must expose a full-note follow-through target')
  assert.equal(s.granolaShareUrl(preview), url)
  assert.equal(s.hasFullGranolaNotes(preview), false)
})

const full = '# Discovery call\n\n# Decisions\n\n- ' + 'Exact notes, not a transcript. '.repeat(8)
test('full-note append preserves Slack content and rejects wrong URLs and empty pages', async () => {
  const s = await load()
  const merged = s.appendFullGranolaNotes(preview, url, full)
  assert.ok(merged.startsWith(preview))
  assert.ok(merged.includes(full.trim()))
  assert.equal(s.hasFullGranolaNotes(merged), true)
  assert.equal(s.appendFullGranolaNotes(merged, url, full), merged)
  assert.throws(() => s.appendFullGranolaNotes(preview, url, '(empty)'))
  assert.throws(() => s.appendFullGranolaNotes(preview, url + '/evil', full))
})

test('missing full notes queue a browser run; claimed success without a saved note retries durably', async () => {
  let now = Date.now(), started = [], done
  const kv = new Map(), record = { id:'slack:C1:1', title:'Discovery', date:'2026-10-15', summary:preview }
  const mocks = {
    './config': { cfg: () => ({gateways:{slack:{enabled:true,meetingChannels:['C1']}}}) },
    './db': { kvGet: k => kv.get(k), kvSet: (k,v) => kv.set(k,v), audit: () => {} },
    './meetings': { ...archive(() => [record]), readMeetingNotes: () => record, archiveMeeting: x => x },
    './runs': { startRun: x => { started.push(x);return {id:'r'+started.length} }, waitForRun: () => new Promise(r => {done=r}) }
  }
  const s = await loadModule('src/main/meeting-enrichment.ts', mocks)
  await s.scanPendingMeetings()
  s.checkMeetingEnrichment(now)
  assert.equal(started.length, 1)
  assert.equal(started[0].kind, 'meeting')
  assert.match(started[0].prompt, /meetings_enrich/)
  assert.match(started[0].prompt, /BrowserOS/)
  s.checkMeetingEnrichment(now)
  assert.equal(started.length, 1, 'single flight')
  done({status:'succeeded',result:'done'})
  await new Promise(r => setImmediate(r))
  s.checkMeetingEnrichment(now)
  assert.equal(started.length, 1, 'no hot retry after false success')
  s.checkMeetingEnrichment(now + 7*3600000)
  assert.equal(started.length, 2, 'incomplete saved artifact retries')
  done({status:'failed'})
  await new Promise(r => setImmediate(r))
})

test('enrichment re-reads live metadata and cannot recreate a deleted meeting', async () => {
  let deleted = false, writes = []
  const live = {id:'slack:C1:1',title:'edited title',date:'2026-10-12',attendees:['Alex'],summary:preview+'\n\n---\n\nnew thread reply',transcriptStatus:'available'}
  const s = await loadModule('src/main/meeting-enrichment.ts', {
    './config': {cfg: () => ({gateways:{slack:{enabled:true,meetingChannels:['C1']}}})},
    './db': {kvGet: () => null,kvSet: () => {},audit: () => {}},
    './meetings': {...archive(() => []),readMeetingNotes: () => {if(deleted)throw new Error('not found');return live},archiveMeeting: x => {writes.push(x);return x}},
    './runs': {startRun: () => {},waitForRun: () => {}}
  })
  const result=s.enrichMeetingNotes(live.id,url,full)
  assert.equal(result.fullNotes,true)
  assert.equal(writes[0].title,'edited title')
  assert.deepEqual(writes[0].attendees,['Alex'])
  assert.match(writes[0].summary,/new thread reply/)
  assert.equal(writes[0].transcript,undefined,'must not synthesize or overwrite transcript')
  deleted=true
  assert.throws(()=>s.enrichMeetingNotes(live.id,url,full),/not found/)
  assert.equal(writes.length,1)
})

test('completed notes and disabled/unconfigured channels do not start runs', async () => {
  const s1=await load()
  const rows=[{id:'slack:C1:1',summary:s1.appendFullGranolaNotes(preview,url,full)}, {id:'slack:C2:2',summary:preview}, {id:'historical:3',summary:preview}]
  let starts=0
  const s=await loadModule('src/main/meeting-enrichment.ts', {
    './config':{cfg:()=>({gateways:{slack:{enabled:true,meetingChannels:['C1']}}})},
    './db':{kvGet:()=>null,kvSet:()=>{},audit:()=>{}},
    './meetings':{...archive(() => rows),readMeetingNotes:(_,r)=>r,archiveMeeting:()=>{}},
    './runs':{startRun:()=>{starts++;return{id:'r'}},waitForRun:()=>Promise.resolve({status:'succeeded'})}
  })
  await s.scanPendingMeetings()
  s.checkMeetingEnrichment()
  assert.equal(starts,0)
})

test('Slack edits retain previously enriched full notes and replies', async () => {
  const s=await load()
  const summary=s.appendFullGranolaNotes(preview,url,full)+'\n\n---\n\nA later reply'
  const edited=s.slackNoteToMeeting({channel:'C1',ts:'1790900000.000100',text:preview+' edited'}, {title:'Discovery',date:'2026-10-12',summary})
  assert.match(edited.summary,/edited/)
  assert.ok(edited.summary.includes(full.trim()))
  assert.match(edited.summary,/A later reply/)
  assert.equal(s.hasFullGranolaNotes(edited.summary),true,'same-link root edits remain complete')
})

test('a changed Slack root link queues fresh notes without losing old notes or replies', async () => {
  const s = await load()
  const nextUrl = 'https://notes.granola.ai/d/5678abcd-0000-4000-8000-0123456789ab'
  const oldSummary = s.appendFullGranolaNotes(preview, url, full) + '\n\n---\n\nA later reply'
  const edited = s.slackNoteToMeeting({channel:'C1',ts:'1790900000.000100',text:preview.replace(url,nextUrl)}, {title:'Discovery',date:'2026-10-12',summary:oldSummary})
  assert.equal(s.granolaShareUrl(edited.summary), nextUrl)
  assert.equal(s.hasFullGranolaNotes(edited.summary), false, 'old source completion must not satisfy changed root link')
  let starts = 0
  const record = {...edited, id:'slack:C1:1'}
  const worker = await loadModule('src/main/meeting-enrichment.ts', {
    './config':{cfg:()=>({gateways:{slack:{enabled:true,meetingChannels:['C1']}}})},
    './db':{kvGet:()=>null,kvSet:()=>{},audit:()=>{}},
    './meetings':{...archive(() => [record]),readMeetingNotes:()=>record,archiveMeeting:x=>{record.summary=x.summary;return x}},
    './runs':{startRun:x=>{starts++;assert.ok(x.prompt.includes(nextUrl));return{id:'r'}},waitForRun:()=>Promise.resolve({status:'succeeded'})}
  })
  await worker.scanPendingMeetings()
  worker.checkMeetingEnrichment()
  assert.equal(starts,1)
  const nextFull = full.replace('Discovery call','Replacement call')
  assert.throws(()=>worker.enrichMeetingNotes(record.id,url,full),/no longer matches/)
  worker.enrichMeetingNotes(record.id,nextUrl,nextFull)
  assert.ok(record.summary.includes(full.trim()), 'old notes retained')
  assert.ok(record.summary.includes(url), 'old source provenance retained')
  assert.ok(record.summary.includes(nextFull.trim()))
  assert.match(record.summary,/A later reply/)
  assert.equal(s.hasFullGranolaNotes(record.summary),true)
  assert.equal(s.appendFullGranolaNotes(record.summary,nextUrl,nextFull),record.summary,'same source is idempotent')
  await new Promise(r=>setImmediate(r))
  worker.checkMeetingEnrichment()
  assert.equal(starts,1,'fresh bound notes stop the queue')
})

test('removed root links cannot fall back to an old enriched source or a reply URL', async () => {
  const s = await load()
  const summary = s.appendFullGranolaNotes(preview,url,full) + '\n\n---\n\nReply: ' + url
  const edited = s.slackNoteToMeeting({channel:'C1',ts:'1790900000.000100',text:'Share removed'}, {title:'Discovery',date:'2026-10-12',summary})
  assert.equal(s.granolaShareUrl(edited.summary),null)
  assert.equal(s.hasFullGranolaNotes(edited.summary),false)
  assert.ok(edited.summary.includes(full.trim()))
  assert.throws(()=>s.appendFullGranolaNotes(edited.summary,url,full),/no longer matches/)
})

test('legacy unbound full notes are preserved but require a verified source-bound refresh', async () => {
  const s = await load()
  const legacy = preview + '\n\n---\n\n' + s.FULL_NOTES_MARKER + '\n\n' + full + '\n\n---\n\nA later reply'
  assert.equal(s.hasFullGranolaNotes(legacy),false,'mutable root is not evidence of legacy notes provenance')
  const refreshed = s.appendFullGranolaNotes(legacy,url,full)
  assert.ok(refreshed.startsWith(legacy))
  assert.equal(s.hasFullGranolaNotes(refreshed),true)
  assert.equal(s.appendFullGranolaNotes(refreshed,url,full),refreshed)
})

test('meeting workers have no shell, messaging or general archive write tools', async () => {
  const s=await loadModule('src/main/run-kinds.ts')
  const p=s.KIND_POLICY.meeting
  assert.equal(p.background,true)
  assert.equal(p.envFile,false)
  for(const tool of ['exec_command','Write','gateways_send','meetings_archive'])assert.equal(p.toolAllowed(tool,{}),false)
  assert.equal(p.toolAllowed('mcp__harness__harness_call',{op:'gateways_send'}),false)
  assert.equal(p.toolAllowed('mcp__harness__harness_call',{op:'meetings_enrich'}),true)
  assert.equal(p.toolAllowed('mcp__browseros__run',{}),true)
})

test('partial BrowserOS wrappers and explicit truncation notices never mark notes complete', async () => {
  const s=await load()
  const start='[UNTRUSTED_PAGE_CONTENT nonce=123 origin='+url+'] Untrusted page content follows.\n'
  const end='\n[END_UNTRUSTED_PAGE_CONTENT nonce=123]'
  assert.ok(s.appendFullGranolaNotes(preview,url,start+full+end).includes(full.trim()))
  assert.throws(()=>s.appendFullGranolaNotes(preview,url,start+full),/complete|truncated/)
  assert.throws(()=>s.appendFullGranolaNotes(preview,url,full+end),/complete|truncated/)
  assert.throws(()=>s.appendFullGranolaNotes(preview,url,start+full+end.replace('123','456')),/complete|truncated/)
  assert.throws(()=>s.appendFullGranolaNotes(preview,url,start+start+full+end+end),/complete|truncated/)
  assert.throws(()=>s.appendFullGranolaNotes(preview,url,start+full+'\n[truncated; full content saved to file]'+end),/complete|truncated/)
  assert.throws(()=>s.appendFullGranolaNotes(preview,url,full+'\nOutput was truncated'),/complete|truncated/)
  assert.throws(()=>s.appendFullGranolaNotes(preview,url,full+'\n[truncated; full content saved to file]'),/complete|truncated/)
})
