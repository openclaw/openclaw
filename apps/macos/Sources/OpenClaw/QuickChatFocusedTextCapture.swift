import AppKit
@preconcurrency import ApplicationServices
import Foundation
import OpenClawKit

struct QuickChatTextContext: Equatable, Sendable {
    let appName: String
    let windowTitle: String
    let text: String
}

struct QuickChatTextCollectionLimits: Equatable, Sendable {
    static let standard = QuickChatTextCollectionLimits(
        maximumDepth: 12,
        maximumElements: 800,
        maximumCharacters: 20000)

    let maximumDepth: Int
    let maximumElements: Int
    let maximumCharacters: Int
}

struct QuickChatTextCollection: Equatable, Sendable {
    let text: String
    let visitedElementCount: Int
    let textEntryCount: Int
    let wasTruncated: Bool
}

struct QuickChatTextTreeChildren: Sendable {
    let nodes: [any QuickChatTextTreeNode]
    let wasTruncated: Bool
}

protocol QuickChatTextTreeNode: Sendable {
    var identity: UInt64 { get }
    func stringValue() -> String?
    func computedName() -> String?
    func children(limit: Int) -> QuickChatTextTreeChildren
}

struct QuickChatCaptureWindow: Sendable {
    let walkDeadline: ContinuousClock.Instant
    let outerDeadline: ContinuousClock.Instant

    init(seconds: TimeInterval, start: ContinuousClock.Instant = .now) {
        self.outerDeadline = start.advanced(by: .seconds(seconds))
        self.walkDeadline = self.outerDeadline.advanced(by: .seconds(-min(1, seconds / 4)))
    }

    func remainingSeconds(now: ContinuousClock.Instant = .now) throws -> TimeInterval {
        guard now < self.outerDeadline else { throw URLError(.timedOut) }
        return now.duration(to: self.outerDeadline) / .seconds(1)
    }

    func messageTimeout(_ limit: Float, now: ContinuousClock.Instant = .now) throws -> Float {
        try min(limit, Float(self.remainingSeconds(now: now)))
    }
}

enum QuickChatFocusedTextCollector {
    static let truncationMarker = String(localized: "… [truncated]")

    static func collect(
        root: any QuickChatTextTreeNode,
        limits: QuickChatTextCollectionLimits = .standard,
        deadline: ContinuousClock.Instant? = nil,
        isCancelled: () -> Bool = { false }) -> QuickChatTextCollection
    {
        let maximumDepth = max(0, limits.maximumDepth)
        let maximumElements = max(1, limits.maximumElements)
        let maximumCharacters = max(1, limits.maximumCharacters)
        var stack: [(node: any QuickChatTextTreeNode, depth: Int, parentTexts: [String])] = [(root, 0, [])]
        var visitedNodeIDs = Set<UInt64>()
        var rendered = ""
        var visitedElementCount = 0
        var textEntryCount = 0
        var wasTruncated = false

        traversal: while let next = stack.popLast() {
            // Unresponsive AX targets can stall per-message; a wall-clock deadline and
            // cooperative cancellation keep the walk bounded regardless of app health.
            if isCancelled() || deadline.map({ ContinuousClock.now >= $0 }) == true {
                wasTruncated = true
                break
            }
            guard visitedNodeIDs.insert(next.node.identity).inserted else { continue }
            guard visitedElementCount < maximumElements else {
                wasTruncated = true
                break
            }
            visitedElementCount += 1

            // Suppress only the parent/child echo (an element repeating its ancestor's
            // text) and same-node repeats; equal text from siblings (table cells,
            // repeated lines) is real document content and must be preserved.
            var ownTexts: [String] = []
            for rawCandidate in [next.node.stringValue(), next.node.computedName()] {
                guard let candidate = rawCandidate?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty,
                      !next.parentTexts.contains(candidate),
                      !ownTexts.contains(candidate)
                else { continue }
                ownTexts.append(candidate)
                let piece = rendered.isEmpty ? candidate : "\n\(candidate)"
                let remaining = maximumCharacters + 1 - rendered.count
                rendered.append(contentsOf: piece.prefix(remaining))
                textEntryCount += 1
                if piece.count >= remaining {
                    wasTruncated = true
                    break traversal
                }
            }

            if next.depth >= maximumDepth {
                let overflow = next.node.children(limit: 1)
                if !overflow.nodes.isEmpty || overflow.wasTruncated {
                    wasTruncated = true
                }
                continue
            }

            let remainingElements = maximumElements - visitedElementCount
            let childResult = next.node.children(limit: max(1, remainingElements))
            if childResult.wasTruncated {
                wasTruncated = true
            }
            let descendantTexts = next.parentTexts + ownTexts
            for child in childResult.nodes.reversed() {
                stack.append((child, next.depth + 1, descendantTexts))
            }
        }

        if wasTruncated {
            rendered = Self.appendingTruncationMarker(to: rendered, maximumCharacters: maximumCharacters)
        }
        return QuickChatTextCollection(
            text: rendered,
            visitedElementCount: visitedElementCount,
            textEntryCount: textEntryCount,
            wasTruncated: wasTruncated)
    }

    private static func appendingTruncationMarker(to text: String, maximumCharacters: Int) -> String {
        guard maximumCharacters > self.truncationMarker.count else {
            return String(self.truncationMarker.prefix(maximumCharacters))
        }
        let bodyLimit = maximumCharacters - Self.truncationMarker.count
        return String(text.prefix(bodyLimit)) + Self.truncationMarker
    }
}

enum QuickChatTextContextCaptureOutcome: Sendable {
    case captured(QuickChatTextContext)
    case failed(String)
    case cancelled
}

@MainActor
enum QuickChatFocusedTextCaptureService {
    static func frontmostApplicationName() -> String {
        NSWorkspace.shared.frontmostApplication?.localizedName?.trimmingCharacters(in: .whitespacesAndNewlines)
            .nonEmpty ?? String(localized: "focused app")
    }

    static func capture() async -> QuickChatTextContextCaptureOutcome {
        guard let application = NSWorkspace.shared.frontmostApplication else {
            return .failed(String(localized: "No focused application is available."))
        }
        let appName = application.localizedName?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty
            ?? application.bundleIdentifier
            ?? String(localized: "Focused app")
        guard application.processIdentifier != getpid(),
              application.bundleIdentifier != Bundle.main.bundleIdentifier
        else {
            return .failed(String(localized: "Focus another app before attaching its text."))
        }

        let hasPermission = await PermissionManager.grantedStatus([.accessibility])[.accessibility] == true
        guard !Task.isCancelled else { return .cancelled }
        if !hasPermission {
            guard AppLaunchRuntimePlan.current.allowsActivation else {
                PermissionManager.reportDeferredRequest()
                return .failed(String(
                    format: String(localized: "Accessibility access is required to attach text from %@."), appName))
            }
            guard await self.confirmAccessibilityRequest(appName: appName) else { return .cancelled }
            guard !Task.isCancelled else { return .cancelled }
            let result = await PermissionManager.ensure([.accessibility], interactive: true)
            guard !Task.isCancelled else { return .cancelled }
            guard result[.accessibility] == true else {
                return .failed(String(
                    format: String(localized: "Accessibility access is required to attach text from %@."), appName))
            }
        }
        return await self.capture(application: application, appName: appName)
    }

    private static func capture(
        application: NSRunningApplication,
        appName: String) async -> QuickChatTextContextCaptureOutcome
    {
        guard !Task.isCancelled else { return .cancelled }
        let messageTimeout = Float(AppTimeouts.seconds("macos.quickChat.axMessage", default: 1))
        let appElement = AXUIElementCreateApplication(application.processIdentifier)
        let configuredWindow = AppTimeouts.overrideMilliseconds("macos.quickChat.capture").map {
            QuickChatCaptureWindow(seconds: Double($0) / 1000)
        }
        do {
            let focusTimeout = try configuredWindow?.messageTimeout(messageTimeout) ?? messageTimeout
            AXUIElementSetMessagingTimeout(appElement, focusTimeout)
            var focusedWindowValue: CFTypeRef?
            let focusedWindowError = AXUIElementCopyAttributeValue(
                appElement,
                kAXFocusedWindowAttribute as CFString,
                &focusedWindowValue)
            guard focusedWindowError == .success,
                  let focusedWindowValue,
                  CFGetTypeID(focusedWindowValue) == AXUIElementGetTypeID()
            else {
                return .failed(String(format: String(localized: "No focused window is available in %@."), appName))
            }
            let focusedWindow = unsafeDowncast(focusedWindowValue, to: AXUIElement.self)
            let window = configuredWindow ?? QuickChatCaptureWindow(seconds: 4)
            let root = try QuickChatAXTextTreeNode(
                element: focusedWindow,
                messageTimeout: window.messageTimeout(messageTimeout))
            let walk = Task.detached(priority: .userInitiated) {
                let title = root.title()?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty
                    ?? String(localized: "Focused Window")
                let collection = QuickChatFocusedTextCollector.collect(
                    root: root,
                    deadline: window.walkDeadline,
                    isCancelled: { Task.isCancelled })
                return (title, collection)
            }
            defer { walk.cancel() }
            // AsyncTimeout does not join a hung AX walk. Forward its cancellation
            // to the detached worker so cooperative traversal also stops.
            let (title, collection) = try await AsyncTimeout.withTimeout(
                seconds: window.remainingSeconds(),
                onTimeout: { URLError(.timedOut) },
                operation: {
                    await withTaskCancellationHandler {
                        await walk.value
                    } onCancel: {
                        walk.cancel()
                    }
                })
            guard collection.textEntryCount > 0 else {
                return .failed(String(format: String(localized: "No readable text was found in %@."), appName))
            }
            return .captured(QuickChatTextContext(
                appName: appName,
                windowTitle: title,
                text: collection.text))
        } catch is CancellationError {
            return .cancelled
        } catch {
            return .failed(String(
                format: String(localized: "%@ is not responding to Accessibility requests."), appName))
        }
    }

    private static func confirmAccessibilityRequest(appName: String) async -> Bool {
        let alert = NSAlert()
        alert.messageText = String(format: String(localized: "Allow OpenClaw to read text from %@"), appName)
        alert.informativeText = String(localized: "Attaching focused-window text uses macOS Accessibility access.")
        alert.addButton(withTitle: String(localized: "Grant Access"))
        alert.addButton(withTitle: String(localized: "Cancel"))
        // User-initiated confirmation owns the only path that may trigger the TCC prompt.
        return await AppActivation.shared.response(to: alert) == .alertFirstButtonReturn
    }
}

private struct QuickChatAXTextTreeNode: QuickChatTextTreeNode, Sendable {
    let element: AXUIElement

    let messageTimeout: Float

    init(element: AXUIElement, messageTimeout: Float) {
        // Messaging timeouts are per element reference; every wrapped descendant needs
        // its own or an unresponsive target stalls each read for the system default.
        AXUIElementSetMessagingTimeout(element, messageTimeout)
        self.messageTimeout = messageTimeout
        self.element = element
    }

    var identity: UInt64 {
        UInt64(CFHash(self.element))
    }

    func stringValue() -> String? {
        self.stringAttribute(kAXValueAttribute)
    }

    func computedName() -> String? {
        let candidates = [
            kAXTitleAttribute,
            kAXValueAttribute,
            kAXIdentifierAttribute,
            kAXDescriptionAttribute,
            kAXHelpAttribute,
            kAXPlaceholderValueAttribute,
        ]
        for attribute in candidates {
            if let value = self.stringAttribute(attribute)?.trimmingCharacters(in: .whitespacesAndNewlines),
               !value.isEmpty
            {
                return value
            }
        }
        // Deliberately no AX-role fallback: a role name like "Window"/"Group" is structure,
        // not readable content. Emitting it would count toward textEntryCount and let a
        // canvas/image-only window send a chip of role words instead of failing with
        // "No readable text".
        return nil
    }

    func children(limit: Int) -> QuickChatTextTreeChildren {
        let attributes = [
            kAXChildrenAttribute,
            kAXVisibleChildrenAttribute,
            "AXChildrenInNavigationOrder",
            kAXRowsAttribute,
            kAXContentsAttribute,
        ]
        var nodes: [any QuickChatTextTreeNode] = []
        var seen = Set<UInt64>()
        var wasTruncated = false

        for attribute in attributes {
            var count: CFIndex = 0
            guard AXUIElementGetAttributeValueCount(
                self.element,
                attribute as CFString,
                &count) == .success,
                count > 0
            else { continue }
            let remaining = limit - nodes.count
            guard remaining > 0 else {
                wasTruncated = true
                break
            }
            if count > remaining {
                wasTruncated = true
            }
            var values: CFArray?
            guard AXUIElementCopyAttributeValues(
                self.element,
                attribute as CFString,
                0,
                min(count, remaining),
                &values) == .success,
                let elements = values as? [AXUIElement]
            else { continue }
            for element in elements {
                let node = QuickChatAXTextTreeNode(element: element, messageTimeout: self.messageTimeout)
                if seen.insert(node.identity).inserted {
                    nodes.append(node)
                }
            }
        }
        return QuickChatTextTreeChildren(nodes: nodes, wasTruncated: wasTruncated)
    }

    func title() -> String? {
        self.stringAttribute(kAXTitleAttribute)
    }

    private func stringAttribute(_ attribute: String) -> String? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(
            self.element,
            attribute as CFString,
            &value) == .success
        else { return nil }
        return value as? String
    }
}
