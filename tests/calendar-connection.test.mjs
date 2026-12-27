import test from 'node:test'
import assert from 'node:assert/strict'
import { loadModule } from './load-module.mjs'
const cloud = { id: 'personal', sourceId: 'icloud-account', title: 'Personal', source: 'iCloud', sourceType: 'caldav', writable: true, color: [.95,.33,.25,1] }
const target = { calendarId: 'personal', sourceId: 'icloud-account' }
test('only writable cloud (non-local) calendars with an account id are eligible, never local lookalikes', async () => {
  const { eligibleCalendar } = await loadModule('src/main/calendar-connection.ts')
  assert.equal(eligibleCalendar(cloud), true)
  for (const patch of [{sourceType:'local'}, {writable:false}, {sourceId:undefined}, {id:''}]) assert.equal(eligibleCalendar({...cloud,...patch}), false)
  assert.equal(eligibleCalendar({...cloud, source:'Google'}), true)
})
test('write target must be explicitly bound to exact live calendar and source ids', async () => {
  const { assertWriteTarget, connectionStatus } = await loadModule('src/main/calendar-connection.ts')
  assert.throws(() => assertWriteTarget(undefined, 'personal', [cloud]), /No cloud calendar write target is bound/)
  assert.throws(() => assertWriteTarget(target, 'other', [cloud]), /bound/)
  assert.throws(() => assertWriteTarget(target, 'personal', [{...cloud,sourceId:'other-account'}]), /no longer/)
  assert.throws(() => assertWriteTarget(target, 'personal', [{...cloud,sourceType:'local'}]), /no longer/)
  assert.deepEqual(assertWriteTarget(target, 'personal', [cloud]), target)
  assert.equal(connectionStatus(undefined,[{...cloud,sourceType:'local'}]).state, 'cloud-calendar-missing')
  assert.equal(connectionStatus(undefined,[cloud]).state, 'binding-required')
  assert.equal(connectionStatus(target,[cloud]).state, 'cloud-bound')
  assert.equal(connectionStatus(target,[cloud]).cloudSyncVerified, false)
})
test('connection diagnostics group visible sources by id without guessing Google account emails', async () => {
  const { connectionStatus } = await loadModule('src/main/calendar-connection.ts')
  const shared = { ...cloud, id: 'shared', title: 'founders@example.com', source: 'Google', sourceId: 'google-one', writable: false }
  const calendars = [cloud, shared, { ...shared, id: 'team', title: 'Team' }, { ...shared, id: 'other', sourceId: 'google-two' }]
  const result = connectionStatus(target, calendars)
  assert.deepEqual(result.sources, [
    { sourceId: 'icloud-account', source: 'iCloud', sourceType: 'caldav', calendarIds: ['personal'], accountEmail: null },
    { sourceId: 'google-one', source: 'Google', sourceType: 'caldav', calendarIds: ['shared', 'team'], accountEmail: null },
    { sourceId: 'google-two', source: 'Google', sourceType: 'caldav', calendarIds: ['other'], accountEmail: null }
  ])
  assert.match(result.accountIdentityNote, /EventKit.*not.*email/)
  assert.match(result.accountIdentityNote, /visible calendars.*not.*all.*accounts/)
  assert.equal(result.state, 'cloud-bound')
  assert.equal(result.cloudSyncVerified, false)
})
test('calendar_connection supplies a Google shared-calendar onboarding path even with no visible calendars', async () => {
  const calls = []
  const { desktopOps } = await loadModule('src/main/ops/desktop-ops.ts', {
    '../config': { cfg: () => ({}), files: {} },
    '../desktop': { desktopNative: async a => { calls.push(a); return [] }, desktopCapture(){}, requestDesktopPermissions(){} },
    '../db': { audit(){} }
  })
  const result = await desktopOps.calendar_connection.handler({}, { actor: 'agent' })
  assert.ok(result.googleCalendarSetup, 'Google onboarding must not depend on an already-connected calendar')
  assert.deepEqual(result.sources, [])
  const setup = result.googleCalendarSetup
  assert.equal(setup.helpUrl, 'https://support.google.com/calendar/answer/99358?hl=en')
  assert.equal(setup.syncSelectionUrl, 'https://www.google.com/calendar/syncselect')
  const instructions = setup.steps.join('\n')
  for (const pattern of [/Settings.*Accounts/, /verify.*email/, /owner.*sign-in/, /Google.*Continue/, /existing.*invitation/, /do not.*re-share/i, /same.*account/, /Save.*refresh/, /calendar_list.*calendar_view/, /bound writable cloud calendar/]) assert.match(instructions, pattern)
  assert.deepEqual(calls, [{ action: 'calendar_list' }], 'diagnostics do not change accounts, permissions or calendars')
  assert.equal(result.state, 'cloud-calendar-missing')
  assert.equal(result.cloudSyncVerified, false)
  assert.match(desktopOps.calendar_list.description, /calendar_connection/)
  assert.match(desktopOps.calendar_connection.description, /Google/)
})
test('calendar_create refuses unbound/local calendars before native write and verifies source each time', async () => {
  const calls=[]; let binding
  const { desktopOps } = await loadModule('src/main/ops/desktop-ops.ts', {
    '../config': { cfg: () => ({calendar:{writeTarget:binding}}), files:{} },
    '../desktop': { desktopNative: async a => { calls.push(a); return a.action==='calendar_list' ? [cloud] : {verified:true} }, desktopCapture(){}, requestDesktopPermissions(){} },
    '../db': {audit(){}}
  })
  const args={calendarId:'personal',title:'family dinner',start:'2026-10-11T12:00:00-04:00',end:'2026-10-11T13:30:00-04:00'}
  await assert.rejects(desktopOps.calendar_create.handler(args,{actor:'agent'}), /No cloud calendar write target is bound/)
  assert.equal(calls.some(a=>a.action==='calendar_create'),false)
  binding=target
  const result=await desktopOps.calendar_create.handler(args,{actor:'agent'})
  assert.equal(calls.at(-1).sourceId,'icloud-account')
  assert.equal(result.cloudSyncVerified,false)
})
test('calendar_create preserves an optional location through to EventKit', async () => {
  const calls=[]
  const { desktopOps } = await loadModule('src/main/ops/desktop-ops.ts', {
    '../config': { cfg: () => ({calendar:{writeTarget:target}}), files:{} },
    '../desktop': { desktopNative: async a => { calls.push(a); return a.action==='calendar_list' ? [cloud] : {verified:true} }, desktopCapture(){}, requestDesktopPermissions(){} },
    '../db': {audit(){}}
  })
  const input={calendarId:'personal',title:'Coffee with Alex',start:'2026-10-21T16:00:00-04:00',end:'2026-10-21T16:45:00-04:00',location:'Corner Coffee, 100 Main St'}
  const parsed=desktopOps.calendar_create.input.parse(input)
  assert.equal(parsed.location,input.location)
  await desktopOps.calendar_create.handler(parsed,{actor:'agent'})
  assert.equal(calls.at(-1).location,input.location)
})
test('calendar_invite validates recipients and adds them through Apple Calendar on the bound iCloud account', async () => {
  const calls=[]; const audits=[]; const native=[]
  const { desktopOps } = await loadModule('src/main/ops/desktop-ops.ts', {
    '../config': { cfg: () => ({calendar:{writeTarget:target}}), files:{} },
    '../calendar-connection': { assertWriteTarget: () => target, connectionStatus(){}, eligibleCalendar(){ return true } },
    '../desktop': { desktopNative: async a => { native.push(a); return a.action==='calendar_list' ? [cloud] : [] }, desktopCapture(){}, requestDesktopPermissions(){} },
    '../calendar-aggregation': { filterCalendarAggregation: x => x },
    '../calendar-invite': { createCalendarInvite: async a => { calls.push(a); return { id:'event-123', verified:true } } },
    '../db': { audit: (...a) => audits.push(a) }
  })
  const input={summary:'Project review',start:'2026-11-02T20:30:00-05:00',end:'2026-11-02T21:30:00-05:00',attendees:['alex@example.com']}
  const parsed=desktopOps.calendar_invite.input.parse(input)
  await assert.rejects(Promise.resolve().then(()=>desktopOps.calendar_invite.input.parse({...input,attendees:['not-email']})))
  const result=await desktopOps.calendar_invite.handler(parsed,{actor:'agent'})
  assert.deepEqual(calls,[{calendarName:cloud.title,...input}])
  assert.deepEqual(native.map(a=>a.action),['calendar_list','calendar_events'])
  assert.equal(result.invitationsRequested,true)
  assert.equal(audits.length,1)
})

test('calendar invites ignore all-day/free events, reject timed conflicts and refuse ambiguous calendar names', async () => {
  let rows = [cloud], events = [], invitations = 0
  const { desktopOps } = await loadModule('src/main/ops/desktop-ops.ts', {
    '../config': { cfg: () => ({ calendar: { writeTarget: target } }), files: {} },
    '../desktop': { desktopNative: async a => a.action === 'calendar_list' ? rows : events, desktopCapture() {}, requestDesktopPermissions() {} },
    '../calendar-invite': { createCalendarInvite: async () => { invitations++; return { id: 'event', verified: true } } },
    '../db': { audit() {} }
  })
  const input = { summary: 'Lunch', start: '2026-11-13T17:00:00Z', end: '2026-11-13T18:00:00Z', attendees: ['test@example.com'] }
  events = [{ title: 'Birthday', start: '2026-11-13T00:00:00Z', end: '2026-11-14T00:00:00Z', allDay: true }, { title: 'Optional', start: input.start, end: input.end, isFree: true }]
  await desktopOps.calendar_invite.handler(input, { actor: 'user' })
  assert.equal(invitations, 1)
  events = [{ title: input.summary, calendarId: cloud.id, start: input.start, end: input.end }]
  await desktopOps.calendar_invite.handler(input, { actor: 'user' })
  assert.equal(invitations, 2, 'native timestamps without milliseconds still identify the existing event on retry')
  events = [{ title: 'Busy', start: input.start, end: input.end, allDay: false, isFree: false }]
  await assert.rejects(desktopOps.calendar_invite.handler(input, { actor: 'user' }), /conflict/)
  rows = [cloud, { ...cloud, id: 'lookalike', sourceType: 'local' }]
  events = []
  await assert.rejects(desktopOps.calendar_invite.handler(input, { actor: 'user' }), /same name|ambiguous/i)
  assert.equal(invitations, 2)
})
test('calendar_replace is limited to a bound target and passes the exact event and location to EventKit', async () => {
  const calls=[]
  const { desktopOps } = await loadModule('src/main/ops/desktop-ops.ts', {
    '../config': { cfg: () => ({calendar:{writeTarget:target}}), files:{} },
    '../desktop': { desktopNative: async a => { calls.push(a); return a.action==='calendar_list' ? [cloud] : {verified:true,originalRemoved:true} }, desktopCapture(){}, requestDesktopPermissions(){} },
    '../db': {audit(){}}
  })
  const input={calendarId:'personal',eventId:'icloud-account:coffee',title:'Coffee with Alex',start:'2026-10-21T16:00:00-04:00',end:'2026-10-21T16:45:00-04:00',location:'Corner Coffee, 100 Main St'}
  const result=await desktopOps.calendar_replace.handler(input,{actor:'agent'})
  assert.deepEqual(calls.at(-1),{action:'calendar_replace',...input,sourceId:'icloud-account'})
  assert.equal(result.originalRemoved,true)
  assert.equal(result.cloudSyncVerified,false)
})
test('binding pins calendar and account ids, refusing local substitutes without changing config', async () => {
  let config={}, rows=[{...cloud,sourceType:'local'}], writes=0
  const { desktopOps } = await loadModule('src/main/ops/desktop-ops.ts', {
    '../config': { cfg: () => config, files:{config:{write: next => {config=next; writes++}}} },
    '../desktop': { desktopNative: async () => rows, desktopCapture(){}, requestDesktopPermissions(){} },
    '../db': {audit(){}}
  })
  await assert.rejects(desktopOps.calendar_bind.handler({calendarId:'personal'},{actor:'agent'}), /local calendars are not eligible/)
  assert.equal(writes,0)
  rows=[cloud]
  const status=await desktopOps.calendar_bind.handler({calendarId:'personal'},{actor:'agent'})
  assert.deepEqual(config.calendar.writeTarget,target)
  assert.equal(status.state,'cloud-bound'); assert.equal(status.cloudSyncVerified,false)
})
