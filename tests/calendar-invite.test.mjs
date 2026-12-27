import test from 'node:test'
import assert from 'node:assert/strict'
import { loadModule } from './load-module.mjs'
import { execFileSync } from 'node:child_process'

test('Calendar invite automation uses the existing Calendar account and verifies attendees', async () => {
  let call
  const { createCalendarInvite } = await loadModule('src/main/calendar-invite.ts', {
    './errors': { UsageError: class UsageError extends Error {} }
  })
  const result = await createCalendarInvite({
    calendarName: 'Personal ', summary: 'Design review',
    start: new Date(2026, 10, 2, 20, 30).toISOString(),
    end: new Date(2026, 10, 2, 21, 30).toISOString(),
    attendees: ['guest@example.com']
  }, async (...args) => { call = args; return { stdout: 'event-123\nverified' } })
  assert.equal(call[0], '/usr/bin/osascript')
  assert.equal(call[1][0], '-e')
  assert.match(call[1][1], /make new attendee/)
  assert.match(call[1][1], /reload calendars/)
  assert.deepEqual(call[1].slice(3), ['Personal ', 'Design review', '2026', '11', '2', '73800', '2026', '11', '2', '77400', 'guest@example.com'])
  assert.deepEqual(result, { id: 'event-123', verified: true })
})

test('Calendar invite automation reports missing macOS Automation approval', async () => {
  const { createCalendarInvite } = await loadModule('src/main/calendar-invite.ts', {
    './errors': { UsageError: class UsageError extends Error {} }
  })
  await assert.rejects(createCalendarInvite({ calendarName:'Calendar', summary:'Test', start:'2026-11-03T08:00:00-05:00', end:'2026-11-03T08:30:00-05:00', attendees:['guest@example.com'] }, async () => {
    throw Object.assign(new Error('not authorized'), { stderr:'Not authorized to send Apple events to Calendar' })
  }), /Calendar automation permission is missing/)
})

test('calendar invite date construction survives the 31st and leap-year changes without touching Calendar', { skip: process.platform !== 'darwin' }, async () => {
  const { createCalendarInvite } = await loadModule('src/main/calendar-invite.ts')
  for (const start of ['2026-02-10T12:00:00-05:00', '2028-02-29T12:00:00-05:00']) {
    let dates
    await createCalendarInvite({ calendarName: 'Test', summary: 'Never sent', start, end: start.replace('12:00', '13:00'), attendees: ['test@example.com'] }, async (_bin, args) => {
      // Execute only the date-building portion; the Calendar application block is never run.
      const prefix = args[1].split('  tell application "Calendar"')[0].replaceAll('current date', 'seedDate').replace(/set (startDate|endDate) to seedDate/g, 'copy seedDate to $1')
      const script = prefix.replace('on run argv', `on run argv\n  set seedDate to current date\n  set day of seedDate to 1\n  set year of seedDate to 2028\n  set month of seedDate to 1\n  set day of seedDate to 31`)
        + '\n  return {year of startDate, month of startDate as integer, day of startDate, time of startDate, year of endDate, month of endDate as integer, day of endDate, time of endDate}\nend run'
      dates = execFileSync('/usr/bin/osascript', ['-e', script, '--', ...args.slice(3)], { encoding: 'utf8' }).trim().split(', ').map(Number)
      return { stdout: 'never-sent\nverified' }
    })
    const expected = [new Date(start), new Date(start.replace('12:00', '13:00'))].flatMap(d => [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds()])
    assert.deepEqual(dates, expected)
  }
})
