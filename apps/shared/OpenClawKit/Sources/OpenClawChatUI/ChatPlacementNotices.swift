import Foundation
import OpenClawKit
import SwiftUI

/// What the open chat's cloud session reports that matters while chatting
/// (ui/src/pages/chat/chat-view-notices-content.tsx): the update it installs before the next reply, and a
/// disk close to full. Only the Gateway's own numbers; no time left, no machine name.
struct ChatPlacementNotices: Equatable {
    struct DiskSpace: Decodable, Equatable {
        let status: String
        let availableBytes: Int64
        let totalBytes: Int64

        var usedPercent: Int {
            guard self.totalBytes > 0 else { return 0 }
            return Int((Double(self.totalBytes - self.availableBytes) / Double(self.totalBytes) * 100).rounded())
        }
    }

    struct RuntimeInstall: Decodable, Equatable {
        let phase: String
        let transferredBytes: Int64
        let totalBytes: Int64
    }

    var install: RuntimeInstall?
    var disk: DiskSpace?

    init(install: RuntimeInstall? = nil, disk: DiskSpace? = nil) {
        self.install = install
        self.disk = disk
    }

    /// The disk is read only while the session's device is active, as the sessions list does.
    init(_ placement: OpenClawChatSessionEntry.Placement?) {
        self.install = placement?.workerRuntimeInstall.flatMap {
            try? GatewayPayloadDecoding.decode($0, as: RuntimeInstall.self)
        }
        self.disk = placement?.state == .active
            ? placement?.diskSpace.flatMap { try? GatewayPayloadDecoding.decode($0, as: DiskSpace.self) }
            : nil
    }

    static let preparingID = "placement-preparing"
    static let diskID = "placement-disk"

    /// Preparing the session: a ring with the bytes while the update transfers, the spinner while it
    /// installs. Nothing to tap; it leaves when the reply starts.
    var preparingStatus: OpenClawChatStatus? {
        guard let install else { return nil }
        let installing = install.phase == "installing" || install.totalBytes <= 0
        let text = installing
            ? String(localized: "Installing the update…")
            : String(
                format: String(localized: "Preparing session · %@ of %@"),
                Self.bytes(install.transferredBytes),
                Self.bytes(install.totalBytes))
        return OpenClawChatStatus(
            id: Self.preparingID,
            priority: OpenClawChatStatusPriority.preparingSession,
            text: text,
            tone: .progress,
            progress: installing ? nil : Double(install.transferredBytes) / Double(install.totalBytes),
            scope: .app)
    }

    /// A critically full disk can stop the agent, so it stays in the strip while it lasts; only the symbol is
    /// red, and there is nothing to tap from the phone.
    var diskStatus: OpenClawChatStatus? {
        guard let disk, disk.status == "critical" else { return nil }
        return OpenClawChatStatus(
            id: Self.diskID,
            priority: OpenClawChatStatusPriority.diskCritical,
            text: String(format: String(localized: "Cloud disk %lld%% full"), disk.usedPercent),
            tone: .critical,
            systemImage: "externaldrive.badge.exclamationmark",
            scope: .app)
    }

    /// A disk that is getting full but still works: one toast when the chat opens, never a standing line.
    var diskWarningToast: OpenClawToast? {
        guard let disk, disk.status == "warning" else { return nil }
        return OpenClawToast(
            String(
                format: String(localized: "Cloud disk %lld%% full · %@ free"),
                disk.usedPercent,
                Self.bytes(disk.availableBytes)),
            systemImage: "externaldrive",
            kind: .warning)
    }

    private static func bytes(_ count: Int64) -> String {
        ByteCountFormatter.string(fromByteCount: count, countStyle: .file)
    }
}

#if os(iOS)
/// Feeds the open chat's cloud session into its status strip. Its owner clears each line, so a chat switch
/// can't leave one behind.
struct ChatPlacementStrip: ViewModifier {
    let viewModel: OpenClawChatViewModel

    func body(content: Content) -> some View {
        let notices = ChatPlacementNotices(self.viewModel.activeSessionEntry()?.placement)
        let strip = self.viewModel.statusStrip
        let warningChat = notices.disk?.status == "warning" ? self.viewModel.sessionKey : nil
        return content
            .onChange(of: notices.preparingStatus, initial: true) { _, status in
                if let status { strip.post(status) } else { strip.clear(ChatPlacementNotices.preparingID) }
            }
            .onChange(of: notices.diskStatus, initial: true) { _, status in
                if let status { strip.post(status) } else { strip.clear(ChatPlacementNotices.diskID) }
            }
            // Once per chat, when it opens or first reports the warning.
            .onChange(of: warningChat, initial: true) { _, key in
                guard key != nil, let toast = notices.diskWarningToast else { return }
                strip.toasts?.post(toast)
            }
    }
}
#endif
