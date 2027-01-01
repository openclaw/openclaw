import OpenClawChatUI
import OpenClawKit
import OSLog
import SwiftUI

struct SessionPreviewItem: Identifiable {
    let id: String
    let role: PreviewRole
    let text: String
}

enum PreviewRole: String {
    case user
    case assistant
    case tool
    case system
    case other

    var label: String {
        switch self {
        case .user: "User"
        case .assistant: "Agent"
        case .tool: "Tool"
        case .system: "System"
        case .other: "Other"
        }
    }
}

@MainActor
final class SessionPreviewCache {
    static let shared = SessionPreviewCache()

    private let now: @Sendable () -> Date
    private var entries: [OpenClawChatSessionTarget: (
        snapshot: SessionMenuPreviewSnapshot, updatedAt: Date, lease: GatewayConnection.ServerLease)] = [:]

    init(now: @escaping @Sendable () -> Date = { Date() }) {
        self.now = now
    }

    func cachedSnapshot(
        for sessionKey: String,
        agentId: String? = nil,
        gateway: GatewayConnection,
        maxAge: TimeInterval? = nil) -> (snapshot: SessionMenuPreviewSnapshot, lease: GatewayConnection.ServerLease)?
    {
        guard let entry = self.entries[.init(sessionKey: sessionKey, agentID: agentId)] else { return nil }
        guard gateway.serverLeaseMatchesCurrentRoute(entry.lease),
              maxAge.map({ self.now().timeIntervalSince(entry.updatedAt) < $0 }) ?? true else { return nil }
        return (entry.snapshot, entry.lease)
    }

    func store(
        snapshot: SessionMenuPreviewSnapshot,
        for sessionKey: String,
        agentId: String? = nil,
        gateway: GatewayConnection,
        lease: GatewayConnection.ServerLease)
    {
        guard !Task.isCancelled, gateway.serverLeaseMatchesCurrentRoute(lease) else { return }
        self.entries[.init(sessionKey: sessionKey, agentID: agentId)] = (snapshot, self.now(), lease)
    }
}

actor SessionPreviewLimiter {
    static let shared = SessionPreviewLimiter(maxConcurrent: 2)

    private var available: Int
    private var waiters: [CheckedContinuation<Void, Never>] = []

    init(maxConcurrent: Int) {
        self.available = max(1, maxConcurrent)
    }

    func withPermit<T>(_ operation: () async throws -> T) async throws -> T {
        await self.acquire()
        defer { self.release() }
        if Task.isCancelled { throw CancellationError() }
        return try await operation()
    }

    private func acquire() async {
        if self.available > 0 {
            self.available -= 1
            return
        }
        await withCheckedContinuation { cont in
            self.waiters.append(cont)
        }
    }

    private func release() {
        if !self.waiters.isEmpty {
            self.waiters.removeFirst().resume()
            return
        }
        self.available += 1
    }
}

struct SessionMenuPreviewSnapshot {
    let items: [SessionPreviewItem]
    let status: SessionMenuPreviewView.LoadStatus
}

struct SessionMenuPreviewView: View {
    let maxLines: Int
    let title: String
    let items: [SessionPreviewItem]
    let status: LoadStatus

    @Environment(\.menuItemHighlighted) private var isHighlighted

    enum LoadStatus: Equatable {
        case loading
        case ready
        case empty
        case error(String)
    }

    private var primaryColor: Color {
        if self.isHighlighted {
            return Color(nsColor: .selectedMenuItemTextColor)
        }
        return Color(nsColor: .labelColor)
    }

    private var secondaryColor: Color {
        if self.isHighlighted {
            return Color(nsColor: .selectedMenuItemTextColor).opacity(0.85)
        }
        return Color(nsColor: .secondaryLabelColor)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 4) {
                Text(self.title)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(self.secondaryColor)
                Spacer(minLength: 8)
            }

            switch self.status {
            case .loading:
                self.placeholder("Loading preview…")
            case .empty:
                self.placeholder("No recent messages")
            case let .error(message):
                self.placeholder(message)
            case .ready:
                if self.items.isEmpty {
                    self.placeholder("No recent messages")
                } else {
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(self.items) { item in
                            self.previewRow(item)
                        }
                    }
                }
            }
        }
        .padding(.vertical, 6)
        .padding(.leading, 16)
        .padding(.trailing, 11)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func previewRow(_ item: SessionPreviewItem) -> some View {
        HStack(alignment: .top, spacing: 4) {
            Text(item.role.label)
                .font(.caption2.monospacedDigit())
                .foregroundStyle(self.roleColor(item.role))
                .frame(width: 50, alignment: .leading)

            Text(item.text)
                .font(.caption)
                .foregroundStyle(self.primaryColor)
                .multilineTextAlignment(.leading)
                .lineLimit(self.maxLines)
                .truncationMode(.tail)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func roleColor(_ role: PreviewRole) -> Color {
        if self.isHighlighted { return Color(nsColor: .selectedMenuItemTextColor).opacity(0.9) }
        switch role {
        case .user: return .accentColor
        case .assistant: return .secondary
        case .tool: return .orange
        case .system: return .gray
        case .other: return .secondary
        }
    }

    private func placeholder(_ text: String) -> some View {
        Text(text)
            .font(.caption)
            .foregroundStyle(self.primaryColor)
    }
}

enum SessionMenuPreviewLoader {
    private static let logger = Logger(subsystem: "ai.openclaw", category: "SessionPreview")
    private static let previewTimeoutSeconds: Double = 4
    static let cacheMaxAgeSeconds: TimeInterval = 30
    private static let previewMaxChars = 240

    private struct PreviewTimeoutError: LocalizedError {
        var errorDescription: String? {
            "preview timeout"
        }
    }

    @MainActor
    static func prewarm(
        sessionKeys: [String],
        maxItems: Int,
        gateway: GatewayConnection = .shared,
        cache: SessionPreviewCache = .shared) async
    {
        var seen = Set<String>()
        let keys = sessionKeys.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty && seen.insert($0).inserted }
        guard !keys.isEmpty else { return }
        do {
            let (payload, lease) = try await self.requestPreview(keys: keys, maxItems: maxItems, gateway: gateway)
            for entry in payload {
                cache.store(
                    snapshot: entry.snapshot,
                    for: entry.key,
                    gateway: gateway,
                    lease: lease)
            }
        } catch {
            let errorDescription = String(describing: error)
            Self.logger.debug(
                "Session preview prewarm failed count=\(keys.count, privacy: .public) " +
                    "error=\(errorDescription, privacy: .public)")
        }
    }

    @MainActor
    static func load(
        sessionKey: String,
        agentId: String? = nil,
        maxItems: Int,
        gateway: GatewayConnection = .shared,
        cache: SessionPreviewCache = .shared) async -> SessionMenuPreviewSnapshot
    {
        if let cached = cache.cachedSnapshot(
            for: sessionKey,
            agentId: agentId,
            gateway: gateway,
            maxAge: cacheMaxAgeSeconds),
            gateway.serverLeaseMatchesCurrentRoute(cached.lease)
        {
            return cached.snapshot
        }

        do {
            let (payload, lease) = try await self.requestPreview(
                keys: [sessionKey], agentId: agentId, maxItems: maxItems, gateway: gateway)
            let entry = payload.first(where: { $0.key == sessionKey }) ?? payload.first
            let snapshot = entry?.snapshot
                ?? SessionMenuPreviewSnapshot(items: [], status: .error("Preview unavailable"))
            cache.store(snapshot: snapshot, for: sessionKey, agentId: agentId, gateway: gateway, lease: lease)
            guard gateway.serverLeaseMatchesCurrentRoute(lease) else { throw CancellationError() }
            return snapshot
        } catch is CancellationError {
            return SessionMenuPreviewSnapshot(items: [], status: .loading)
        } catch {
            if let fallback = cache.cachedSnapshot(for: sessionKey, agentId: agentId, gateway: gateway),
               gateway.serverLeaseMatchesCurrentRoute(fallback.lease)
            {
                return fallback.snapshot
            }
            let errorDescription = String(describing: error)
            Self.logger.warning(
                "Session preview failed session=\(sessionKey, privacy: .public) " +
                    "error=\(errorDescription, privacy: .public)")
            return SessionMenuPreviewSnapshot(items: [], status: .error("Preview unavailable"))
        }
    }

    private static func requestPreview(
        keys: [String],
        agentId: String? = nil,
        maxItems: Int,
        gateway: GatewayConnection) async throws
        -> ([(key: String, snapshot: SessionMenuPreviewSnapshot)], GatewayConnection.ServerLease)
    {
        let boundedItems = self.normalizeMaxItems(maxItems)
        let timeoutMs = Int(self.previewTimeoutSeconds * 1000)
        return try await SessionPreviewLimiter.shared.withPermit {
            try await AsyncTimeout.withTimeout(
                seconds: self.previewTimeoutSeconds,
                onTimeout: { PreviewTimeoutError() },
                operation: {
                    let lease: GatewayConnection.ServerLease = if let connected = await gateway.captureServerLease() {
                        connected
                    } else {
                        try await gateway.acquireServerLease()
                    }
                    if keys == ["global"], let agentId {
                        let request = OpenClawChatGatewayRequests.history(
                            sessionKey: "global",
                            agentID: agentId,
                            limit: 1000,
                            maxChars: self.previewMaxChars,
                            timeoutMs: timeoutMs)
                        let data = try await gateway.request(request, ifCurrentServerLease: lease)
                        let history = try JSONDecoder().decode(OpenClawChatHistoryPayload.self, from: data)
                        var items: [SessionPreviewItem] = []
                        for (index, raw) in (history.messages ?? []).reversed().enumerated() {
                            let message = try GatewayPayloadDecoding.decode(raw, as: OpenClawChatMessage.self)
                            let role = PreviewRole(rawValue: message.role.lowercased()) ?? .other
                            guard role == .user || role == .assistant else { continue }
                            let text = ChatMessageVisibleText.visibleText(in: message)
                                .trimmingCharacters(in: .whitespacesAndNewlines)
                            guard !text.isEmpty else { continue }
                            items.append(SessionPreviewItem(id: "global-\(index)", role: role, text: text))
                            if items.count == boundedItems { break }
                        }
                        let snapshot = SessionMenuPreviewSnapshot(items: items, status: items.isEmpty ? .empty : .ready)
                        return ([("global", snapshot)], lease)
                    }
                    let payload = try await gateway.sessionsPreview(
                        keys: keys,
                        limit: boundedItems,
                        maxChars: self.previewMaxChars,
                        timeoutMs: timeoutMs,
                        ifCurrentServerLease: lease)
                    return (payload.previews.map { ($0.key, self.snapshot(from: $0, maxItems: maxItems)) }, lease)
                })
        }
    }

    private static func snapshot(
        from entry: OpenClawSessionPreviewEntry,
        maxItems: Int) -> SessionMenuPreviewSnapshot
    {
        let items = self.previewItems(from: entry, maxItems: maxItems)
        let normalized = entry.status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let status: SessionMenuPreviewView.LoadStatus = switch normalized {
        case "ok": items.isEmpty ? .empty : .ready
        case "empty": .empty
        case "missing": .error("Thread missing")
        case "cold": .error("History archived; open chat to restore")
        default: .error("Preview unavailable")
        }
        return SessionMenuPreviewSnapshot(items: normalized == "cold" ? [] : items, status: status)
    }

    private static func normalizeMaxItems(_ maxItems: Int) -> Int {
        max(1, min(maxItems, 50))
    }

    private static func previewItems(
        from entry: OpenClawSessionPreviewEntry,
        maxItems: Int) -> [SessionPreviewItem]
    {
        let boundedItems = self.normalizeMaxItems(maxItems)
        let built: [SessionPreviewItem] = entry.items.enumerated().compactMap { index, item in
            let text = item.text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty else { return nil }
            let role = PreviewRole(rawValue: item.role.lowercased()) ?? .other
            return SessionPreviewItem(id: "\(entry.key)-\(index)", role: role, text: text)
        }

        let trimmed = built.suffix(boundedItems)
        return Array(trimmed.reversed())
    }
}
