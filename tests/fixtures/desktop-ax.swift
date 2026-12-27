import AppKit
import ApplicationServices
import Foundation

let scenario = CommandLine.arguments[1]
let child = AXUIElementCreateApplication(999999)
func requireAX() {}
func appTarget() -> NSRunningApplication { NSRunningApplication.current }
func fail(_ message: String) -> Never {
    print(String(data: try! JSONSerialization.data(withJSONObject: ["error": message]), encoding: .utf8)!)
    exit(1)
}
func readAttribute(_ element: AXUIElement, _ name: CFString, _ value: UnsafeMutablePointer<CFTypeRef?>) -> AXError {
    let isChild = CFEqual(element, child)
    switch name as String {
    case "AXRole": value.pointee = (isChild ? "AXTextField" : "AXApplication") as CFString
    case "AXSubrole" where isChild: value.pointee = "AXSecureTextField" as CFString
    case "AXValue" where isChild: value.pointee = "never-return-this-password" as CFString
    case "AXChildren":
        if isChild { return .attributeUnsupported }
        switch scenario {
        case "timeout": return .cannotComplete
        case "disabled": return .apiDisabled
        case "unsupported": return .attributeUnsupported
        case "empty": value.pointee = [] as CFArray
        default: value.pointee = [child] as CFArray
        }
    default: return .attributeUnsupported
    }
    return .success
}
// DRIVER_HELPERS
var result: Any = [:]
switch "ax_tree" {
// DRIVER_TRAVERSAL
default: fatalError("Unexpected action")
}
print(String(data: try! JSONSerialization.data(withJSONObject: result), encoding: .utf8)!)
