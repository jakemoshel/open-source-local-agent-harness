import test from 'node:test'
import assert from 'node:assert/strict'
import { loadModule } from './load-module.mjs'

test('calendar aggregation excludes configured calendars and events but preserves everything else', async () => {
  const { filterCalendarAggregation } = await loadModule('src/main/calendar-aggregation.ts')
  const hidden = 'school-holidays'
  const snapshot = {
    calendars: [{ id: 'work' }, { id: hidden }],
    events: [{ calendarId: 'work', title: 'one' }, { calendarId: hidden, title: 'two' }],
    fetchedAt: 'now',
    truncated: false
  }
  assert.deepEqual(filterCalendarAggregation(snapshot, [hidden]), {
    calendars: [{ id: 'work' }], events: [{ calendarId: 'work', title: 'one' }], fetchedAt: 'now', truncated: false
  })
  assert.deepEqual(filterCalendarAggregation(snapshot.events, [hidden]), [{ calendarId: 'work', title: 'one' }])
  assert.equal(filterCalendarAggregation(snapshot, []).events.length, 2)
})

test('calendar aggregation also matches configured names when EventKit returns a changed calendar identifier', async () => {
  const { filterCalendarAggregation } = await loadModule('src/main/calendar-aggregation.ts')
  const snapshot = {
    calendars: [{ id: 'new-eventkit-id', title: 'Holidays in United States' }, { id: 'school', title: 'School' }],
    events: [{ calendarId: 'new-eventkit-id', calendar: 'Holidays in United States', title: 'Veterans Day' }, { calendarId: 'school', calendar: 'School', title: 'Class' }]
  }
  assert.deepEqual(filterCalendarAggregation(snapshot, [], ['holidays in united states']), {
    calendars: [{ id: 'school', title: 'School' }],
    events: [{ calendarId: 'school', calendar: 'School', title: 'Class' }]
  })
})
