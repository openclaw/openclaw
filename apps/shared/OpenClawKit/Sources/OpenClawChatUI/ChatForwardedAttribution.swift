#if os(iOS)
import Combine
import SwiftUI

struct ChatForwardedSource: Equatable {
    let name: String?
    let link: OpenClawChatSessionLink?
    var isAutomation = false
    var automationID: String?
    var sentTitle: String?

    var url: URL? {
        guard let link, case let .key(key) = link.reference else { return nil }
        return URL(string: key)
    }

    func needsAccessRefresh(for key: String?) -> Bool {
        guard let link, case let .key(sourceKey) = link.reference else { return false }
        return key == nil || key == sourceKey
    }
}

public struct OpenClawForwardedSessionAccess {
    public let generation: UInt64
    let canRead: @MainActor (OpenClawChatSessionLink) async -> Bool
    let readSend: @MainActor (_ sessionKey: String, _ runID: String) async -> Data?
    let resender: OpenClawSentMessageResender?

    public init(
        generation: UInt64,
        readSend: @escaping @MainActor (_ sessionKey: String, _ runID: String) async -> Data? = { _, _ in nil },
        resender: OpenClawSentMessageResender? = nil,
        canRead: @escaping @MainActor (OpenClawChatSessionLink) async -> Bool)
    {
        self.generation = generation
        self.readSend = readSend
        self.resender = resender
        self.canRead = canRead
    }
}

public struct OpenClawSentMessageResender {
    public struct Message {
        public let sessionKey: String
        public let sessionID: String
        public let text: String
        public let runID: String
    }

    let isAllowed: @MainActor () async -> Bool
    let send: @MainActor (Message) async throws -> Void

    public init(
        isAllowed: @escaping @MainActor () async -> Bool,
        send: @escaping @MainActor (Message) async throws -> Void)
    {
        self.isAllowed = isAllowed
        self.send = send
    }
}

extension EnvironmentValues {
    @Entry public var openClawAutomationName: (@MainActor (String) async -> String?)?
    @Entry public var openClawForwardedSessionAccess: OpenClawForwardedSessionAccess?
    @Entry public var openClawForwardedSession: ((OpenClawChatSessionLink) -> Void)?
}

extension OpenClawChatViewModel {
    func refreshForwardedAccessIfNeeded(_ event: OpenClawChatTransportEvent) {
        guard case let .sessionsChanged(change) = event else { return }
        let key = change.sessionKey ?? change.session?.key
        if let key { self.sessionChanges.send(key) }
        if change.reason == "sharing" { self.forwardedSharingChanges.send(key) }
    }

    func forwardedSource(for message: OpenClawChatMessage) -> ChatForwardedSource? {
        guard message.role == "assistant" || message.role == "user" else { return nil }
        let sender = message.senderSession?.dictionaryValue
        let provenance = message.provenance
        let automation = message.openclawAutomation
        let directRun = message.role == "assistant" && automation?.kind == "cron" &&
            ChatPayloadDecoding.trimmedNonEmptyString(automation?.jobId) != nil &&
            ChatPayloadDecoding.trimmedNonEmptyString(automation?.runId) != nil
        let forwardedRun = provenance?.kind == "internal_system" && provenance?.sourceTool == "cron" &&
            ChatPayloadDecoding.trimmedNonEmptyString(provenance?.jobId) != nil &&
            ChatPayloadDecoding.trimmedNonEmptyString(provenance?.runId) != nil &&
            ChatPayloadDecoding.trimmedNonEmptyString(provenance?.sourceSessionKey) != nil
        let key = ChatPayloadDecoding.trimmedNonEmptyString(sender?["sessionKey"]?.stringValue)
        guard message.isForwardedTurnBoundary || directRun || forwardedRun || key != nil else {
            return nil
        }
        let link = key.flatMap(OpenClawChatSessionLink.key)
        let isAutomation = directRun || forwardedRun ||
            key.map(OpenClawChatSessionListVisibility.isCronSessionDisplayKey) == true
        let label = ChatPayloadDecoding.trimmedNonEmptyString(sender?["label"]?.stringValue)
            ?? key.flatMap(addressedChatName(for:))
        if isAutomation {
            let trigger = key?.wholeMatch(of: /agent:[^:]+:cron:([^:]+):trigger/)
            let id = directRun ? automation?.jobId : trigger.map { String($0.1) }
            return ChatForwardedSource(
                name: label == key || label == id ? nil : label,
                link: link,
                isAutomation: true,
                automationID: id)
        }
        let name = label
            ?? key.map(ChatSessionSidebarModel.displayName(forKey:))
            ?? ChatPayloadDecoding.trimmedNonEmptyString(sender?["agentId"]?.stringValue)
        return ChatForwardedSource(name: name, link: link)
    }
}

struct ChatForwardedAttributionLine: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.openClawChatUserAccent) private var userAccent
    @Environment(\.openClawForwardedSession) private var open
    @Environment(\.openClawForwardedSessionAccess) private var access
    @Environment(\.openClawChatSessionLinkAvailable) private var isAvailable
    @State private var checked: (target: AccessTarget, readable: Bool)?
    @Environment(\.openClawAutomationName) private var readAutomationName
    @State private var automation: (target: AutomationTarget, name: String?)?
    @State private var sharingRevision: UInt64 = 0
    let source: ChatForwardedSource
    let sharingChanges: PassthroughSubject<String?, Never>

    private struct AccessTarget: Equatable {
        let generation: UInt64
        let sharingRevision: UInt64
        let link: OpenClawChatSessionLink
    }

    private struct AutomationTarget: Equatable {
        let id: String
        let generation: UInt64
        let sharingRevision: UInt64
    }

    var body: some View {
        let job = self.source.automationID.flatMap { id in
            self.access
                .map { AutomationTarget(id: id, generation: $0.generation, sharingRevision: self.sharingRevision) }
        }
        let jobName = self.automation?.target == job ? self.automation?.name : nil
        let target = self.source.link.flatMap { link in
            self.access.map {
                AccessTarget(generation: $0.generation, sharingRevision: self.sharingRevision, link: link)
            }
        }
        let pending = target != nil && self.checked?.target != target && self.open != nil
        let canOpen = target != nil && !pending && self.checked?.readable == true && self.open != nil
        Group {
            let format = canOpen || pending ? String(localized: "From %@") : String(localized: "Forwarded from %@")
            let isSent = self.source.sentTitle != nil
            let title = self.source.sentTitle ?? (jobName ?? self.source.name).map { String(format: format, $0) }
                ?? String(localized: "Forwarded message")
            let isLink = target != nil && self.open != nil && self.checked?.readable == true &&
                self.checked?.target.link == target?.link && self.source.url.flatMap { self.isAvailable?($0) } != false
            let ink = isLink
                ? OpenClawChatTheme.messageLink(in: self.colorScheme, accent: self.userAccent)
                : OpenClawChatTheme.placeholder
            let label = HStack(spacing: 5) {
                Image(systemName: isSent ? "bubble.left" :
                    self.source.isAutomation ? "clock" : "arrowshape.turn.up.right")
                    .font(isLink ? OpenClawChatTypography.footnote : OpenClawChatTypography.footnoteSemiBold)
                    .imageScale(.small)
                    .accessibilityHidden(true)
                Text(verbatim: title)
                    .font(OpenClawChatTypography.footnote)
                    .lineLimit(1)
                    .truncationMode(.tail)
                if canOpen {
                    Image(systemName: "chevron.forward")
                        .font(OpenClawChatTypography.caption)
                        .imageScale(.small)
                        .accessibilityHidden(true)
                }
            }
            .foregroundStyle(ink)
            Group {
                if canOpen, let link = source.link, let open {
                    Button { open(link) } label: {
                        label
                            .accessibilityHidden(true)
                            .padding(.vertical, 13)
                            .contentShape(Rectangle())
                            .padding(.vertical, -13)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(Text(verbatim: title))
                    .accessibilityHint(isSent ? Text(verbatim: "") : Text("Opens the source chat"))
                    .accessibilityAddTraits(.isLink)
                } else {
                    label.accessibilityElement(children: .combine)
                }
            }
            .accessibilityIdentifier("chat-forwarded-attribution")
        }
        .onReceive(self.sharingChanges) { key in
            guard job != nil || self.source.needsAccessRefresh(for: key) else { return }
            self.sharingRevision &+= 1
        }
        .task(id: job) {
            guard let job, let readAutomationName else { return }
            let name = await readAutomationName(job.id)
            guard !Task.isCancelled else { return }
            self.automation = (job, name)
        }
        .task(id: target) {
            guard let target, let access else { return }
            let readable = await access.canRead(target.link)
            guard !Task.isCancelled else { return }
            self.checked = (target, readable)
        }
    }
}
#endif
