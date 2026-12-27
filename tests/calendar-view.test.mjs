import test from 'node:test'
import assert from 'node:assert/strict'
import { loadModule } from './load-module.mjs'
import { readFileSync } from 'node:fs'

test('native input releases shortcut modifiers and does not inherit them into Unicode text', () => {
  const source = readFileSync('resources/desktop/driver.swift', 'utf8')
  assert.match(source, /e\.flags = down \? flags : \[\]/)
  const typing = source.slice(source.indexOf('case "type":'), source.indexOf('case "key":'))
  assert.match(typing, /e\.flags = \[\]/)
})

test('calendar dates validate input and advance by calendar days across DST', async () => {
  const old = process.env.TZ; process.env.TZ = 'America/New_York'
  try {
    const { dateFromKey, shiftDate, weekRange } = await loadModule('src/shared/calendar.ts')
    for (const bad of ['', '2026-02-30', '2026-13-01', '2026-2-01', 'bad']) assert.throws(() => dateFromKey(bad))
    assert.equal(shiftDate('2026-12-31', 1), '2027-01-01')
    assert.equal(shiftDate('2026-03-08', 1), '2026-03-09')
    const spring = weekRange('2026-03-08'), fall = weekRange('2026-11-01')
    assert.equal((Date.parse(spring.end) - Date.parse(spring.start)) / 3600000, 167)
    assert.equal((Date.parse(fall.end) - Date.parse(fall.start)) / 3600000, 169)
  } finally { if (old === undefined) delete process.env.TZ; else process.env.TZ = old }
})
test('day grouping includes overnight and multi-day events but excludes exclusive endpoints', async () => {
  const old = process.env.TZ; process.env.TZ = 'America/New_York'
  try {
    const { eventsForDay, calendarColor } = await loadModule('src/shared/calendar.ts')
    const e = (id, start, end, allDay = false) => ({ id, title:id, start, end, allDay })
    const events = [e('ends','2026-10-10T23:00:00-04:00','2026-10-11T00:00:00-04:00'), e('overnight','2026-10-10T23:00:00-04:00','2026-10-11T02:00:00-04:00'), e('multi','2026-10-10T00:00:00-04:00','2026-10-13T00:00:00-04:00',true), e('later','2026-10-12T00:00:00-04:00','2026-10-12T01:00:00-04:00')]
    assert.deepEqual(eventsForDay(events,'2026-10-11').map(e=>e.id), ['multi','overnight'])
    assert.equal(calendarColor([2,-1,NaN]), 'rgb(255,0,128)')
    assert.equal(calendarColor([]), 'rgb(128,128,128)')
  } finally { if (old === undefined) delete process.env.TZ; else process.env.TZ = old }
})
test('calendar_view is a single read-only native snapshot and reports truncation without claiming sync', async () => {
  const calls=[]
  const cloud={id:'personal',sourceId:'account',source:'iCloud',sourceType:'caldav',title:'Personal',writable:true,color:[.95,.33,.25]}
  const { desktopOps } = await loadModule('src/main/ops/desktop-ops.ts', {
    '../config': { cfg:()=>({calendar:{writeTarget:{calendarId:'personal',sourceId:'account'}}}),files:{} },
    '../desktop': { desktopNative:async a=>{calls.push(a);return {calendars:[cloud],events:[],truncated:true,...a}},desktopCapture(){},requestDesktopPermissions(){} },
    '../db':{audit(){throw new Error('Read should not write an audit')}}
  })
  const args={start:'2026-10-11T00:00:00-04:00',end:'2026-10-18T00:00:00-04:00'}
  const r=await desktopOps.calendar_view.handler(desktopOps.calendar_view.input.parse(args),{actor:'agent'})
  assert.deepEqual(calls,[{action:'calendar_snapshot',...args}]); assert.equal(r.truncated,true)
  assert.equal(r.connection.state,'cloud-bound'); assert.equal(r.connection.cloudSyncVerified,false)
  for(const end of [args.start,'2026-10-10T00:00:00-04:00','2026-12-01T00:00:00-04:00']) assert.throws(()=>desktopOps.calendar_view.input.parse({...args,end}))
})
