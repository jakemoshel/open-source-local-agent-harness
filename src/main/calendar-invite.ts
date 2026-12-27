import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { UsageError } from './errors'

const execFileP = promisify(execFile)

export type CalendarInviteInput = {
  calendarName: string; summary: string; start: string; end: string; attendees: string[]
}

function dateParts(value: string) {
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) throw new UsageError('Invalid event time')
  return [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds()].map(String)
}

export async function createCalendarInvite(input: CalendarInviteInput, run: typeof execFileP = execFileP) {
  const script = `on run argv
  set calendarName to item 1 of argv
  set eventTitle to item 2 of argv
  set startDate to current date
  set day of startDate to 1
  set year of startDate to (item 3 of argv) as integer
  set month of startDate to (item 4 of argv) as integer
  set day of startDate to (item 5 of argv) as integer
  set time of startDate to (item 6 of argv) as integer
  set endDate to current date
  set day of endDate to 1
  set year of endDate to (item 7 of argv) as integer
  set month of endDate to (item 8 of argv) as integer
  set day of endDate to (item 9 of argv) as integer
  set time of endDate to (item 10 of argv) as integer
  tell application "Calendar"
    set matchingCalendars to every calendar whose name is calendarName
    if (count of matchingCalendars) is not 1 then error "Calendar name is ambiguous or missing; refusing to guess"
    set targetCalendar to item 1 of matchingCalendars
    set matches to (every event of targetCalendar whose summary is eventTitle and start date is startDate and end date is endDate)
    if (count of matches) > 1 then error "Multiple exact events match; refusing to guess"
    if (count of matches) is 1 then
      set theEvent to item 1 of matches
    else
      set theEvent to make new event at end of events of targetCalendar with properties {summary:eventTitle, start date:startDate, end date:endDate}
    end if
    repeat with i from 11 to (count of argv)
      set guestEmail to item i of argv
      set presentEmails to email of every attendee of theEvent
      if presentEmails does not contain guestEmail then
        make new attendee at end of attendees of theEvent with properties {email:guestEmail}
      end if
    end repeat
    reload calendars
    set finalEmails to email of every attendee of theEvent
    repeat with i from 11 to (count of argv)
      if finalEmails does not contain (item i of argv) then error "Calendar did not retain attendee " & (item i of argv)
    end repeat
    return (uid of theEvent) & linefeed & "verified"
  end tell
end run`
  const args = [input.calendarName, input.summary, ...dateParts(input.start), ...dateParts(input.end), ...input.attendees]
  let stdout: string
  try {
    ({ stdout } = await run('/usr/bin/osascript', ['-e', script, '--', ...args], { timeout: 60_000, maxBuffer: 1024 * 1024 }))
  } catch (error) {
    const message = error && typeof error === 'object' && 'stderr' in error && typeof error.stderr === 'string' ? error.stderr.trim() : ''
    if (/not authorized|not permitted|automation/i.test(message)) throw new UsageError('Calendar automation permission is missing. Allow Jarvis to control Calendar in System Settings, then retry.')
    throw new UsageError(`Calendar could not add the invite: ${message || 'Apple Calendar scripting failed'}`)
  }
  const [eventId, verified] = stdout.trim().split(/\r?\n/)
  if (!eventId || verified !== 'verified') throw new UsageError('Calendar did not verify the event and attendee; check Calendar before retrying.')
  return { id: eventId, verified: true }
}
