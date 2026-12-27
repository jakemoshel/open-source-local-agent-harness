import AppKit
import ApplicationServices
import EventKit
import Foundation

// Short-lived, model-independent desktop driver. Input/output are JSON, never shell code.
func fail(_ message: String) -> Never {
    let data = try! JSONSerialization.data(withJSONObject: ["error": message])
    print(String(data: data, encoding: .utf8)!)
    exit(1)
}
let input = FileHandle.standardInput.readDataToEndOfFile()
guard let a = try? JSONSerialization.jsonObject(with: input) as? [String: Any], let action = a["action"] as? String else { fail("Invalid JSON action") }
let store = EKEventStore()
func status() -> [String: Any] {
    return ["accessibility": AXIsProcessTrusted(), "screenRecording": CGPreflightScreenCaptureAccess(), "calendar": EKEventStore.authorizationStatus(for: .event).rawValue]
}
func waitFor(_ start: (@escaping (Bool, Error?) -> Void) -> Void) -> Bool {
    var done = false, granted = false, failure: Error?
    start { ok, error in DispatchQueue.main.async { granted = ok; failure = error; done = true } }
    let deadline = Date().addingTimeInterval(90)
    while !done && Date() < deadline { RunLoop.current.run(until: Date().addingTimeInterval(0.05)) }
    if !done { fail("Calendar permission request timed out without a macOS decision; access is not granted") }
    if let error = failure { fail("Calendar permission request failed: \(error.localizedDescription)") }
    return granted
}
func requireAX() { if !AXIsProcessTrusted() { fail("Accessibility not granted to the responsible app. Approve Jarvis in System Settings.") } }
func requireCalendar() {
    let s = EKEventStore.authorizationStatus(for: .event)
    guard s == .fullAccess else { fail("Calendar full access not granted. Run permissions_request and approve the macOS dialog.") }
}
func number(_ key: String) -> Double { guard let n = a[key] as? NSNumber else { fail("Missing number: \(key)") }; return n.doubleValue }
func point() -> CGPoint { CGPoint(x: number("x"), y: number("y")) }
func event(_ type: CGEventType, _ p: CGPoint, _ button: CGMouseButton = .left) {
    guard let e = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: p, mouseButton: button) else { fail("Could not create input event") }
    e.flags = []
    e.post(tap: .cghidEventTap)
}
func appTarget() -> NSRunningApplication {
    guard let id = a["app"] as? String, let app = NSWorkspace.shared.runningApplications.first(where: { $0.bundleIdentifier == id || $0.localizedName == id }) else { fail("App is not running; use list_apps first") }
    return app
}
func attribute(_ e: AXUIElement, _ name: String) -> CFTypeRef? { var v: CFTypeRef?; return AXUIElementCopyAttributeValue(e, name as CFString, &v) == .success ? v : nil }
func iso(_ d: Date) -> String { ISO8601DateFormatter().string(from: d) }
func date(_ key: String) -> Date {
    guard let text = a[key] as? String else { fail("Missing date: \(key)") }
    let f = ISO8601DateFormatter()
    if let d = f.date(from: text) { return d }
    f.formatOptions.insert(.withFractionalSeconds)
    guard let d = f.date(from: text) else { fail("Use ISO 8601 with timezone: \(key)") }
    return d
}
func calendarRow(_ c: EKCalendar) -> [String: Any] {
    let color = c.cgColor.components ?? []
    let types: [EKSourceType: String] = [.local: "local", .exchange: "exchange", .calDAV: "caldav", .mobileMe: "mobileme", .subscribed: "subscribed", .birthdays: "birthdays"]
    return ["id": c.calendarIdentifier, "title": c.title, "source": c.source.title, "sourceId": c.source.sourceIdentifier,
            "sourceType": types[c.source.sourceType] ?? "unknown", "localOnly": c.source.sourceType == .local,
            "writable": c.allowsContentModifications, "color": color]
}
func canonical(_ title: String) -> String {
    normalizedCalendarTitle(title).lowercased()
}
func normalizedCalendarTitle(_ title: String) -> String {
    title.trimmingCharacters(in: .whitespacesAndNewlines)
        .replacingOccurrences(of: "’", with: "'")
        .replacingOccurrences(of: "‘", with: "'")
}
var result: Any = ["ok": true]
switch action {
case "status": result = status()
case "request":
    if a["accessibility"] as? Bool == true { _ = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary) }
    if a["screenRecording"] as? Bool == true { _ = CGRequestScreenCaptureAccess() }
    if a["calendar"] as? Bool == true, EKEventStore.authorizationStatus(for: .event) == .notDetermined {
        _ = waitFor { completion in store.requestFullAccessToEvents(completion: completion) }
    }
    result = status()
case "list_apps":
    result = NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular }.map { ["name": $0.localizedName ?? "", "bundleId": $0.bundleIdentifier ?? "", "pid": $0.processIdentifier] as [String: Any] }
case "quit_app":
    guard let name = a["app"] as? String, !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { fail("Missing app name or bundle id") }
    guard let app = NSWorkspace.shared.runningApplications.first(where: { $0.localizedName == name || $0.bundleIdentifier == name }) else {
        result = ["app": name, "running": false, "terminated": true]
        break
    }
    let requested = app.terminate()
    let deadline = Date().addingTimeInterval(3)
    while requested && !app.isTerminated && Date() < deadline { RunLoop.current.run(until: Date().addingTimeInterval(0.05)) }
    result = ["app": app.localizedName ?? name, "running": !app.isTerminated, "quitRequested": requested, "terminated": app.isTerminated]
case "focus_app":
    let app = appTarget()
    result = ["activated": app.activate(options: []), "app": app.bundleIdentifier ?? ""]
case "ax_tree":
    requireAX()
    let app = appTarget(), root = AXUIElementCreateApplication(app.processIdentifier)
    AXUIElementSetMessagingTimeout(root, 2)
    var rows: [[String: Any]] = [], seen = Set<AXUIElement>()
    var rootChildrenStatus = AXError.success
    func walk(_ e: AXUIElement, _ depth: Int) {
        if depth > 12 || rows.count >= 500 || seen.contains(e) { return }
        seen.insert(e)
        var row: [String: Any] = ["index": rows.count, "depth": depth]
        for key in ["AXRole", "AXSubrole", "AXTitle", "AXDescription", "AXValue"] {
            if let v = attribute(e, key), CFGetTypeID(v) == CFStringGetTypeID() { row[key] = String(describing: v).prefix(500).description }
        }
        // Never return password values, even if an application exposes them.
        if (row["AXRole"] as? String) == "AXSecureTextField" || (row["AXSubrole"] as? String) == "AXSecureTextField" { row.removeValue(forKey: "AXValue") }
        rows.append(row)
        var children: CFTypeRef?
        let childrenStatus = AXUIElementCopyAttributeValue(e, "AXChildren" as CFString, &children)
        if depth == 0 { rootChildrenStatus = childrenStatus }
        if childrenStatus == .success, let children = children as? [AXUIElement] { for child in children { walk(child, depth + 1) } }
    }
    walk(root, 0)
    guard rows.count > 1 else {
        fail("Accessibility tree unavailable for \(app.localizedName ?? "app") (pid \(app.processIdentifier), active: \(app.isActive)): no descendants; AXChildren status \(rootChildrenStatus.rawValue). Check desktop_status for native-helper access, confirm the target with list_apps and verify focus_app succeeded before retrying. The app may not expose accessible UI or may be unresponsive; use desktop_capture to inspect visible UI instead. An empty tree does not verify UI state or calendar sync.")
    }
    result = ["app": app.bundleIdentifier ?? "", "elements": rows, "truncated": rows.count >= 500]
case "click", "move", "drag":
    requireAX()
    let p = point()
    if action == "move" { event(.mouseMoved, p) }
    else if action == "drag" {
        let target = CGPoint(x: number("toX"), y: number("toY"))
        event(.leftMouseDown, p)
        for i in 1...20 { let t = Double(i)/20; event(.leftMouseDragged, CGPoint(x: p.x+(target.x-p.x)*t, y: p.y+(target.y-p.y)*t)); usleep(10_000) }
        event(.leftMouseUp, target)
    } else {
        let right = a["button"] as? String == "right", count = a["count"] as? Int ?? 1
        for i in 1...count {
            for type in [right ? CGEventType.rightMouseDown : .leftMouseDown, right ? .rightMouseUp : .leftMouseUp] {
                let e = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: p, mouseButton: right ? .right : .left)!
                e.flags = []
                e.setIntegerValueField(.mouseEventClickState, value: Int64(i)); e.post(tap: .cghidEventTap)
                usleep(30_000)
            }
        }
    }
case "type":
    requireAX()
    guard let text = a["text"] as? String else { fail("Missing text") }
    // Small Unicode batches avoid app/event length limits; never split a surrogate pair.
    let scalars = Array(text.unicodeScalars)
    var offset = 0
    while offset < scalars.count {
        var chars: [UniChar] = []
        while offset < scalars.count {
            let next = Array(String(scalars[offset]).utf16)
            if chars.count + next.count > 16 { break }
            chars.append(contentsOf: next); offset += 1
        }
        for down in [true, false] {
            let e = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: down)!
            // A prior synthetic shortcut can leave combined-session modifiers set.
            // Plain Unicode input must never inherit command/option and become a shortcut.
            e.flags = []
            chars.withUnsafeBufferPointer { b in e.keyboardSetUnicodeString(stringLength: b.count, unicodeString: b.baseAddress!) }
            e.post(tap: .cghidEventTap)
        }
        usleep(10_000)
    }
case "key":
    requireAX()
    let codes: [String: CGKeyCode] = ["a":0,"s":1,"d":2,"f":3,"h":4,"g":5,"z":6,"x":7,"c":8,"v":9,"b":11,"q":12,"w":13,"e":14,"r":15,"y":16,"t":17,"o":31,"u":32,"i":34,"p":35,"l":37,"j":38,"k":40,"n":45,"m":46,"return":36,"tab":48,"space":49,"backspace":51,"escape":53,"left":123,"right":124,"down":125,"up":126,"delete":117,"home":115,"end":119,"pageup":116,"pagedown":121]
    guard let key = a["key"] as? String, let code = codes[key.lowercased()] else { fail("Unsupported key") }
    var flags = CGEventFlags()
    for m in a["modifiers"] as? [String] ?? [] {
        switch m { case "command": flags.insert(.maskCommand); case "shift": flags.insert(.maskShift); case "option": flags.insert(.maskAlternate); case "control": flags.insert(.maskControl); default: fail("Unsupported modifier") }
    }
    for down in [true, false] { let e = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down)!; e.flags = down ? flags : []; e.post(tap: .cghidEventTap) }
case "scroll":
    requireAX()
    let dy = Int32(number("dy")), dx = Int32(number("dx"))
    let e = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0)!
    e.flags = []
    e.post(tap: .cghidEventTap)
case "calendar_list":
    requireCalendar(); result = store.calendars(for: .event).map(calendarRow)
case "calendar_events", "calendar_snapshot":
    requireCalendar()
    let start = date("start"), end = date("end")
    guard end > start, end.timeIntervalSince(start) <= 31*86400 else { fail("Date range must be positive and at most 31 days") }
    let events = store.events(matching: store.predicateForEvents(withStart: start, end: end, calendars: nil)).sorted {
        if $0.startDate != $1.startDate { return $0.startDate < $1.startDate }
        return ($0.eventIdentifier ?? "") < ($1.eventIdentifier ?? "")
    }
    let rows = events.prefix(1000).map { e in
        ["id": e.eventIdentifier ?? "", "title": e.title ?? "", "start": iso(e.startDate), "end": iso(e.endDate), "location": e.location as Any? ?? NSNull(), "allDay": e.isAllDay, "isFree": e.availability == .free, "calendarId": e.calendar.calendarIdentifier, "calendar": e.calendar.title] as [String: Any]
    }
    if action == "calendar_snapshot" {
        result = ["start": a["start"]!, "end": a["end"]!, "fetchedAt": iso(Date()), "calendars": store.calendars(for: .event).map(calendarRow), "events": rows, "truncated": events.count > 1000] as [String: Any]
    } else { result = rows }
case "calendar_create":
    requireCalendar()
    guard let id = a["calendarId"] as? String, let sourceId = a["sourceId"] as? String,
          let c = store.calendar(withIdentifier: id), c.source.sourceIdentifier == sourceId,
          c.source.sourceType != .local, c.allowsContentModifications else { fail("Writes require the explicitly bound writable cloud calendar and account ids. Local-only calendars are not eligible.") }
    guard let title = a["title"] as? String, !title.isEmpty else { fail("Missing title") }
    let start = date("start"), end = date("end")
    let location = (a["location"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
    guard location == nil || !(location?.isEmpty ?? true) else { fail("Location must not be blank") }
    guard end > start, end.timeIntervalSince(start) <= 86400 else { fail("Block duration must be positive and at most 24h") }
    let existing = store.events(matching: store.predicateForEvents(withStart: start, end: end, calendars: [c]))
    if let e = existing.first(where: { $0.title == title && $0.location == location && abs($0.startDate.timeIntervalSince(start)) < 1 && abs($0.endDate.timeIntervalSince(end)) < 1 }) {
        result = ["id": e.eventIdentifier ?? "", "alreadyExists": true, "calendarId": id, "location": e.location as Any? ?? NSNull()]
    } else {
        let allEvents = store.events(matching: store.predicateForEvents(withStart: start, end: end, calendars: nil))
        guard !allEvents.contains(where: { !$0.isAllDay && $0.availability != .free && $0.startDate < end && $0.endDate > start }) else { fail("Existing timed event on a readable calendar conflicts with this block") }
        let e = EKEvent(eventStore: store); e.calendar = c; e.title = title; e.location = location; e.startDate = start; e.endDate = end
        do { try store.save(e, span: .thisEvent, commit: true) } catch { fail(error.localizedDescription) }
        guard let saved = store.event(withIdentifier: e.eventIdentifier), saved.title == title, saved.location == location,
              saved.calendar.calendarIdentifier == id,
              abs(saved.startDate.timeIntervalSince(start)) < 1,
              abs(saved.endDate.timeIntervalSince(end)) < 1 else { fail("Event save could not be verified; do not retry blindly") }
        result = ["id": saved.eventIdentifier ?? "", "calendarId": id, "title": saved.title ?? "", "start": iso(saved.startDate), "end": iso(saved.endDate), "location": saved.location as Any? ?? NSNull(), "verified": true]
    }
case "calendar_replace":
    requireCalendar()
    guard let id = a["calendarId"] as? String, let sourceId = a["sourceId"] as? String,
          let c = store.calendar(withIdentifier: id), c.source.sourceIdentifier == sourceId,
          c.source.sourceType != .local, c.allowsContentModifications else { fail("Writes require the explicitly bound writable cloud calendar and account ids.") }
    guard let eventId = a["eventId"] as? String, let old = store.event(withIdentifier: eventId),
          old.calendar.calendarIdentifier == id,
          let title = a["title"] as? String, old.title == title else { fail("The replacement target could not be verified in the bound calendar") }
    let start = date("start"), end = date("end")
    guard end > start, end.timeIntervalSince(start) <= 86400,
          abs(old.startDate.timeIntervalSince(start)) < 1, abs(old.endDate.timeIntervalSince(end)) < 1,
          !old.isAllDay else { fail("The replacement target's time no longer matches") }
    guard let rawLocation = a["location"] as? String else { fail("Missing location") }
    let location = rawLocation.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !location.isEmpty else { fail("Location must not be blank") }
    let allEvents = store.events(matching: store.predicateForEvents(withStart: start, end: end, calendars: nil))
    guard !allEvents.contains(where: {
        let readOnlyMirror = $0.eventIdentifier != eventId && !$0.calendar.allowsContentModifications && $0.title == title &&
            abs($0.startDate.timeIntervalSince(start)) < 1 && abs($0.endDate.timeIntervalSince(end)) < 1
        return $0.eventIdentifier != eventId && !$0.isAllDay && $0.availability != .free && $0.startDate < end && $0.endDate > start && !readOnlyMirror
    }) else { fail("Another timed event conflicts with this replacement") }
    let replacement = EKEvent(eventStore: store)
    replacement.calendar = c; replacement.title = title; replacement.location = location; replacement.startDate = start; replacement.endDate = end
    do { try store.save(replacement, span: .thisEvent, commit: true) } catch { fail(error.localizedDescription) }
    guard let saved = store.event(withIdentifier: replacement.eventIdentifier), saved.title == title,
          saved.calendar.calendarIdentifier == id, saved.location == location,
          abs(saved.startDate.timeIntervalSince(start)) < 1, abs(saved.endDate.timeIntervalSince(end)) < 1 else {
        fail("Replacement saved but could not be verified; original retained, do not retry blindly")
    }
    do {
        try store.remove(old, span: .thisEvent, commit: true)
        result = ["id": saved.eventIdentifier ?? "", "replacedEventId": eventId, "calendarId": id, "title": title, "start": iso(saved.startDate), "end": iso(saved.endDate), "location": saved.location ?? "", "verified": true, "originalRemoved": true]
    } catch {
        result = ["id": saved.eventIdentifier ?? "", "replacedEventId": eventId, "calendarId": id, "title": title, "start": iso(saved.startDate), "end": iso(saved.endDate), "location": saved.location ?? "", "verified": true, "originalRemoved": false, "cleanupError": error.localizedDescription]
    }
default: fail("Unsupported action")
}
do { let data = try JSONSerialization.data(withJSONObject: result, options: [.sortedKeys]); print(String(data: data, encoding: .utf8)!) } catch { fail(error.localizedDescription) }
