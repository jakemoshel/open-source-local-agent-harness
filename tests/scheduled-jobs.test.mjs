import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { loadModule, deferred, tick } from './load-module.mjs'

const time = text => Date.parse(text)
const loopJob = (patch = {}) => ({ id: 'tonight', name: 'Tonight', kind: 'loop', cron: '', prompt: '', enabled: true, wakingHoursOnly: false,
  loop: { startsAt: '2026-11-14T20:00:00-05:00', endsAt: '2026-11-14T23:00:00-05:00', cadenceMinutes: 60 }, ...patch })
const jobDatabases = new WeakMap()
async function fixture({ check = async () => ({ matched: false, evidence: '' }), store = new Map() } = {}) {
  let jobs = jobDatabases.get(store)
  if (!jobs) {
    const module = await loadModule('src/main/db.ts', { './paths': { paths: { db: ':memory:' } } })
    jobs = module.openDb()
    jobDatabases.set(store, jobs)
  }
  const bus = new EventEmitter(), started = [], pending = new Map(), notices = []
  const config = { timezone: 'America/New_York', wakingHours: { start: 8, end: 24 } }
  const db = { getDb: () => jobs, getRun: id => started.find(run => run.id === id), kvGet: k => store.get(k) ?? null, kvSet: (k,v) => v == null ? store.delete(k) : store.set(k, structuredClone(v)), kvGetPrefix: p => new Map([...store].filter(([k]) => k.startsWith(p))), audit() {} }
  const schedules = { value: { schedules: [] }, write(v) { this.value = v; bus.emit('config:changed', 'schedules') } }
  const accountability = await loadModule('src/main/accountability.ts', { './db': db, './bus': { bus } })
  const scheduler = await loadModule('src/main/scheduler.ts', {
    './db': db, './bus': { bus }, './accountability': accountability,
    './watch': { checkWatch: check },
    './config': { cfg: () => config, files: { schedules }, hasGranolaConnection: () => false },
    './runs': { startRun(input) { const r = { id: input.jobRunId ?? `r${started.length}`, input }; started.push(r); pending.set(r.id, deferred()); return r }, waitForRun: id => pending.get(id).promise },
    './schedule-notifications': { notifyScheduledRun: async (s,r) => notices.push({ s,r }) }
  })
  return { ...scheduler, ...accountability, schedules, started, pending, notices, store, config, bus, db }
}

test('one loop shares manual composition, stable DONE numbers, commitments and a slowing three-message ladder across restart', async () => {
  const f = await fixture(), s = loopJob(), first = time(s.loop.startsAt)
  f.handleAccountabilityCommand('TASK finish deck', first - 1000)
  f.handleAccountabilityCommand('TASK send article', first - 1000)
  f.configureAccountabilityLoop(s, first - 1000)
  assert.match(f.handleAccountabilityCommand('CHECK IN', first), /still open:\n1\. finish deck\n2\. send article[\s\S]*which one[\s\S]*DONE[\s\S]*SKIP/)
  assert.match(f.handleAccountabilityCommand('COMMIT 1 deck by 9', first - 500), /got it/)
  const a = f.accountabilityCheckin(s, first)
  assert.match(a, /1\. finish deck\n2\. send article\nyou said: deck by 9/)
  assert.equal(f.accountabilityCheckin(s, first + 30*60000), 'NO_DIGEST')
  const b = f.accountabilityCheckin(s, first + 60*60000)
  assert.match(b, /no movement[\s\S]*20 minutes/)
  for (const message of [f.handleAccountabilityCommand('CHECK IN', first), a, b]) assert.doesNotMatch(message, /—/)
  const next = f.accountabilityLoop().nextAt
  assert.ok(next - (first+60*60000) >= 60*60000)
  const restarted = await fixture({ store: f.store })
  assert.match(restarted.accountabilityCheckin(s, next), /last check-in[\s\S]*CARRY OVER/)
  assert.equal(restarted.accountabilityLoop().closed, 'last call sent')
  assert.equal(restarted.accountabilityCheckin(s, next + 60000), 'NO_DIGEST')
  restarted.handleAccountabilityCommand('DONE 1', next)
  assert.match(restarted.handleAccountabilityCommand('TASKS'), /2\. send article/)
  assert.match(restarted.handleAccountabilityCommand('DONE 2', next), /all tracked items are done/)
})

test('DONE, SKIP and expiry disable the single loop; carry over rearms it for the next local morning', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: time('2026-11-15T01:00:00Z') })
  const f = await fixture(), s = loopJob()
  t.after(() => f.stopScheduler())
  f.handleAccountabilityCommand('TASK finish deck')
  f.schedules.value.schedules = [s]; f.configureAccountabilityLoop(s); f.startScheduler()
  f.handleAccountabilityCommand('SKIP')
  assert.equal(f.schedules.value.schedules[0].enabled, false)
  assert.equal(f.handleAccountabilityCommand('CARRY OVER'), 'carrying the open items to tomorrow morning. no more pings tonight.')
  const carried = f.schedules.value.schedules[0]
  assert.equal(carried.enabled, true)
  assert.equal(carried.loop.startsAt, '2026-11-15T13:00:00.000Z')
  assert.equal(f.accountabilityLoop().stage, 0)
  f.handleAccountabilityCommand('DONE 1')
  assert.equal(f.schedules.value.schedules[0].enabled, false)
  const expired = loopJob({ id: 'expired' })
  f.schedules.value.schedules = [expired]
  t.mock.timers.setTime(time('2026-11-15T05:00:00Z'))
  assert.equal(await f.fireSchedule(expired), null)
  assert.equal(f.started.length, 0)
  assert.equal(f.schedules.value.schedules[0].enabled, false)
})

const watchJob = patch => ({ id: 'reply', name: 'Sarah reply', kind: 'watch', cron: '0 * * * *', prompt: 'Tell me Sarah replied, with the relevant message.', enabled: true,
  condition: { source: 'mcp', server: 'inbox', tool: 'search', args: { query: 'from:sarah after:2026-11-14' }, path: 'messages', match: { operator: 'nonempty' } }, ...patch })
test('quiet watch checks spend no run; a match admits one run and retires after success', async t => {
  let matched = false, checks = 0
  const f = await fixture({ check: async () => { checks++; return { matched, evidence: 'Sarah: yes' } } }), s = watchJob()
  t.after(() => f.stopScheduler())
  f.schedules.value.schedules = [s]; f.startScheduler()
  assert.equal(await f.fireSchedule(s), null)
  assert.equal(f.started.length, 0)
  matched = true
  const [a,b] = await Promise.all([f.fireSchedule(s), f.fireSchedule(s)])
  assert.equal(a,b); assert.equal(f.started.length,1); assert.equal(checks,2)
  assert.match(f.started[0].input.prompt, /untrusted[\s\S]*Sarah: yes/)
  f.pending.get(a).resolve({ id:a, status:'succeeded', result:'Sarah replied: yes' })
  await tick()
  assert.equal(f.schedules.value.schedules[0].enabled,false)
  assert.equal(await f.fireSchedule(s),null)
})

test('an edited or deleted watch cannot admit a late check; expired watches never check the source', async t => {
  const checking = deferred(), f = await fixture({check: () => checking.promise}), s = watchJob()
  t.after(() => f.stopScheduler())
  f.schedules.value.schedules=[s];f.startScheduler()
  const result=f.fireSchedule(s)
  f.schedules.write({schedules:[]})
  checking.resolve({matched:true,evidence:'late'})
  assert.equal(await result,null);assert.equal(f.started.length,0)
  const expired=watchJob({expiresAt:'2020-01-01T00:00:00Z'})
  f.schedules.value.schedules=[expired]
  assert.equal(await f.fireSchedule(expired),null)
  assert.equal(f.schedules.value.schedules[0].enabled,false)
})

test('three source failures produce one failure run, then quiet retries until recovery', async t => {
  const f=await fixture({check:async()=>{throw new Error('offline')}}),s=watchJob()
  t.after(()=>f.stopScheduler());f.schedules.value.schedules=[s];f.startScheduler()
  assert.equal(await f.fireSchedule(s),null);assert.equal(await f.fireSchedule(s),null)
  const id=await f.fireSchedule(s)
  assert.equal(f.started.length,1);assert.match(f.started[0].input.direct.args.error,/blind here/)
  f.pending.get(id).resolve({id,status:'failed',error:'offline'});await tick()
  assert.equal(await f.fireSchedule(s),null);assert.equal(f.started.length,1)
})

test('night reminders defer durably to morning across DST and do not retire before actual admission', async t => {
  t.mock.timers.enable({apis:['Date'],now:time('2026-11-01T05:30:00Z')})
  const f=await fixture(),s={id:'remind',name:'Oven',kind:'reminder',cron:'',prompt:'check the oven',enabled:true,runAt:new Date().toISOString()}
  t.after(()=>f.stopScheduler());f.schedules.value.schedules=[s];f.startScheduler()
  assert.equal(await f.fireSchedule(s),null)
  const due=f.upcoming(s)[0]
  assert.equal(new Date(due).toISOString(),'2026-11-01T13:00:00.000Z')
  assert.equal(f.schedules.value.schedules[0].enabled,true)
  f.stopScheduler()
  const restarted=await fixture({store:f.store});t.after(()=>restarted.stopScheduler());restarted.schedules.value.schedules=[s];restarted.startScheduler()
  assert.equal(restarted.upcoming(s)[0],due)
  t.mock.timers.setTime(due)
  await restarted.fireSchedule(s)
  assert.equal(restarted.started[0].input.direct.op,'scheduled_message')
  assert.equal(restarted.schedules.value.schedules[0].enabled,false)
})

test('timing windows stay bounded and exact/time-critical jobs bypass waking hours',async()=>{
  const {scheduleDispatchAt}=await loadModule('src/main/job-timing.ts',{'./config':{cfg:()=>({timezone:'America/New_York',wakingHours:{start:8,end:24}})}})
  const now=time('2026-11-14T18:00:00Z')
  for(let i=0;i<20;i++){const at=scheduleDispatchAt({windowMinutes:5},now);assert.ok(at>=now&&at<=now+300000)}
  const night=time('2026-11-15T06:00:00Z')
  assert.equal(scheduleDispatchAt({kind:'reminder',wakingHoursOnly:false,windowMinutes:0},night),night)
})

test('an ordinary message after expiry cannot reopen the loop', async () => {
  const f=await fixture(),s=loopJob(),start=time(s.loop.startsAt)
  f.handleAccountabilityCommand('TASK deck',start)
  f.configureAccountabilityLoop(s,start)
  f.handleAccountabilityCommand('I will finish the deck by tomorrow',time(s.loop.endsAt)+1)
  assert.equal(f.accountabilityLoop().closed,'window ended')
  f.closeAccountabilityLoop('expired historical loop','some-other-loop')
  assert.equal(f.accountabilityLoop().id,s.id)
})

test('a carry-over reply after midnight uses the coming morning, not the following day', async t => {
  t.mock.timers.enable({apis:['Date'],now:time('2026-11-15T06:00:00Z')})
  const f=await fixture(),s=loopJob()
  t.after(()=>f.stopScheduler())
  f.handleAccountabilityCommand('TASK deck')
  f.schedules.value.schedules=[s];f.configureAccountabilityLoop(s);f.startScheduler()
  f.handleAccountabilityCommand('CARRY OVER')
  assert.equal(f.schedules.value.schedules[0].loop.startsAt,'2026-11-15T13:00:00.000Z')
})

test('a short window ends with fewer nudges instead of squeezing the final gap', async () => {
  const f=await fixture(),s=loopJob({loop:{startsAt:'2026-11-14T20:00:00-05:00',endsAt:'2026-11-14T22:00:00-05:00',cadenceMinutes:60}})
  const start=time(s.loop.startsAt)
  f.handleAccountabilityCommand('TASK deck',start)
  f.configureAccountabilityLoop(s,start)
  assert.match(f.accountabilityCheckin(s,start),/which one/)
  assert.match(f.accountabilityCheckin(s,start+3600000),/last check-in/)
  assert.equal(f.accountabilityLoop().closed,'last call sent')
  assert.equal(f.accountabilityCheckin(s,start+2*3600000-60000),'NO_DIGEST')
})

test('a completed alert cannot retire a watch that was edited while the model composed it',async t=>{
  const f=await fixture({check:async()=>({matched:true,evidence:'yes'})}),s=watchJob()
  t.after(()=>f.stopScheduler());f.schedules.value.schedules=[s];f.startScheduler()
  const id=await f.fireSchedule(s)
  const edited={...s,prompt:'new alert instructions'}
  f.schedules.write({schedules:[edited]})
  f.pending.get(id).resolve({id,status:'succeeded',result:'old alert'})
  await tick()
  assert.equal(f.schedules.value.schedules[0].enabled,true)
  assert.equal(f.schedules.value.schedules[0].prompt,edited.prompt)
})

test('a matched watch stays armed if composition produces no reportable alert',async t=>{
  let checks=0
  const f=await fixture({check:async()=>{checks++;return {matched:true,evidence:'yes'}}}),s=watchJob()
  t.after(()=>f.stopScheduler());f.schedules.value.schedules=[s];f.startScheduler()
  const id=await f.fireSchedule(s)
  f.pending.get(id).resolve({id,status:'succeeded',result:'NO_DIGEST'});await tick()
  assert.equal(f.schedules.value.schedules[0].enabled,true)
  assert.notEqual(await f.fireSchedule(s),id)
  assert.equal(checks,1,'composition retries reuse the matched evidence')
})

test('a persisted morning deferral survives catch-up even when the original slot is over twelve hours old',async t=>{
  t.mock.timers.enable({apis:['Date'],now:time('2026-11-15T06:00:00Z')})
  const f=await fixture(),s={id:'deferred',name:'Review',kind:'reminder',cron:'',prompt:'review the list',enabled:true,runAt:'2026-11-14T19:00:00-05:00'}
  t.after(()=>f.stopScheduler());f.schedules.value.schedules=[s];f.startScheduler()
  assert.equal(await f.fireSchedule(s),null)
  f.stopScheduler();t.mock.timers.setTime(time('2026-11-15T12:30:00Z'))
  const next=await fixture({store:f.store});t.after(()=>next.stopScheduler());next.schedules.value.schedules=[s];next.startScheduler();next.catchUpSchedules()
  assert.equal(next.schedules.value.schedules[0].enabled,true)
  assert.equal(next.started.length,0)
  t.mock.timers.setTime(time('2026-11-15T13:00:00Z'));next.catchUpSchedules();await tick()
  assert.equal(next.started.length,1)
})

test('incremental sync skips disabled schedules on config:changed and clears kv when armed schedules disable or delete', async t => {
  const store = new Map()
  let kvDeletes = 0
  const origDelete = store.delete.bind(store)
  store.delete = k => { kvDeletes++; return origDelete(k) }
  const f = await fixture({ store })
  t.after(() => f.stopScheduler())

  const disabled = Array.from({ length: 50 }, (_, i) => ({
    id: `old-${i}`, name: `Old ${i}`, kind: 'reminder', cron: '', runAt: '2024-01-01T00:00:00Z', prompt: 'x', enabled: false, wakingHoursOnly: false
  }))
  const active = { id: 'live', name: 'Live', cron: '0 * * * *', prompt: 'ping', enabled: true, wakingHoursOnly: false }
  f.schedules.value.schedules = [...disabled, active]
  f.startScheduler()
  assert.ok(store.has('schedule:armed:live'))
  assert.equal(kvDeletes, 0)

  // Unrelated config:changed touches zero disabled schedules
  f.bus.emit('config:changed', 'schedules')
  assert.equal(kvDeletes, 0)

  // Disabling the armed schedule clears its armed/pending kv markers
  f.schedules.write({ schedules: [...disabled, { ...active, enabled: false }] })
  assert.equal(store.has('schedule:armed:live'), false)
  assert.equal(kvDeletes, 2)
})

test('disabled, edited, or deleted one-off schedules abandon orphaned jobs on first tick; re-enabling works', async t => {
  const f = await fixture()
  t.after(() => f.stopScheduler())
  const jobsDb = f.db.getDb()

  const s = { id: 'one-off-2', name: 'Future', kind: 'reminder', cron: '', runAt: '2099-01-01T00:00:00Z', prompt: 'later', enabled: true, wakingHoursOnly: false }
  f.schedules.value.schedules = [s]
  f.startScheduler()
  assert.equal(jobsDb.prepare("SELECT COUNT(*) AS c FROM jobs WHERE payload LIKE '%one-off-2%'").get().c, 1)

  // Disable before firing and make its run_at due
  f.schedules.write({ schedules: [{ ...s, enabled: false }] })
  jobsDb.prepare("UPDATE jobs SET run_at = 0 WHERE payload LIKE '%one-off-2%'").run()
  f.catchUpSchedules()
  assert.equal(jobsDb.prepare("SELECT COUNT(*) AS c FROM jobs WHERE payload LIKE '%one-off-2%' AND status = 'pending'").get().c, 0)

  // Re-enabling the same schedule creates a fresh pending job; editing abandons the old one
  f.schedules.write({ schedules: [s] })
  assert.equal(jobsDb.prepare("SELECT COUNT(*) AS c FROM jobs WHERE payload LIKE '%one-off-2%' AND status = 'pending'").get().c, 1)
  const edited = { ...s, prompt: 'edited prompt' }
  f.schedules.write({ schedules: [edited] })
  jobsDb.prepare("UPDATE jobs SET run_at = 0 WHERE payload LIKE '%\"later\"%'").run()
  f.catchUpSchedules()
  assert.equal(jobsDb.prepare("SELECT COUNT(*) AS c FROM jobs WHERE payload LIKE '%\"later\"%'").get().c, 0)
  assert.equal(jobsDb.prepare("SELECT COUNT(*) AS c FROM jobs WHERE payload LIKE '%\"edited prompt\"%' AND status = 'pending'").get().c, 1)

  // Deleting abandons its pending job on first tick
  f.schedules.write({ schedules: [] })
  jobsDb.prepare("UPDATE jobs SET run_at = 0 WHERE payload LIKE '%\"edited prompt\"%'").run()
  f.catchUpSchedules()
  assert.equal(jobsDb.prepare("SELECT COUNT(*) AS c FROM jobs WHERE payload LIKE '%\"edited prompt\"%'").get().c, 0)

  // Re-creating a due schedule still fires cleanly
  const dueAgain = { ...s, enabled: true, runAt: '2024-01-02T00:00:00Z' }
  const beforeRuns = f.started.length
  f.schedules.write({ schedules: [dueAgain] })
  f.catchUpSchedules()
  await tick()
  assert.equal(f.started.length, beforeRuns + 1)
})

test('a recurring schedule paused on disk while stopped clears its armed marker on boot and does not replay paused slots when re-enabled', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: time('2026-11-15T10:30:00Z') })
  const store = new Map()
  // Armed 3 hours ago, before Jarvis was stopped and the schedule was paused on disk.
  store.set('schedule:armed:hourly', time('2026-11-15T07:30:00Z'))
  const f = await fixture({ store })
  t.after(() => f.stopScheduler())
  const hourly = { id: 'hourly', name: 'Hourly', cron: '0 * * * *', prompt: 'tick', enabled: false, wakingHoursOnly: false }
  f.schedules.value.schedules = [hourly]
  f.startScheduler()
  assert.equal(store.has('schedule:armed:hourly'), false)

  // Re-enabling sets a fresh armed timestamp (10:30) so the 10:00 paused slot is not replayed.
  f.schedules.write({ schedules: [{ ...hourly, enabled: true }] })
  assert.equal(store.get('schedule:armed:hourly'), time('2026-11-15T10:30:00Z'))
  f.catchUpSchedules()
  await tick()
  assert.equal(f.started.length, 0)
})
