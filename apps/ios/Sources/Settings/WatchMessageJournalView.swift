import OpenClawChatUI
import OpenClawKit
import SwiftUI

struct WatchMessageJournalView: View {
    @Environment(NodeAppModel.self) private var appModel
    @State private var journal: OpenClawWatchMessageJournal?
    @State private var entries: [OpenClawWatchMessageEntry] = []
    @State private var connections: GatewaySettingsStore.GatewayRegistry = .empty
    @State private var pendingDiscard: OpenClawWatchMessageEntry?
    @State private var isUpdating = false
    @State private var didLoad = false
    @State private var notice: String?
    @State private var refreshID = 0

    var body: some View {
        List {
            if let notice = self.notice {
                Section {
                    Text(notice)
                        .font(SettingsType.label)
                    Button {
                        self.refreshID &+= 1
                    } label: {
                        Text("Try again")
                            .font(SettingsType.label)
                    }
                }
            } else if let warning = self.appModel.watchChatDeliveryWarning {
                Text(warning)
                    .font(SettingsType.label)
                    .foregroundStyle(OpenClawBrand.warn)
            }
            ForEach(self.entries) { entry in
                self.message(entry)
            }
        }
        .listStyle(.plain)
        .overlay {
            if !self.didLoad, self.appModel.watchChatDeliveryWarning == nil {
                ProgressView()
            } else if self.entries.isEmpty, self.notice == nil, self.appModel.watchChatDeliveryWarning == nil {
                ContentUnavailableView {
                    Label {
                        Text("No saved Watch messages")
                            .font(OpenClawType.headline)
                    } icon: {
                        Image(systemName: "applewatch")
                    }
                }
            }
        }
        .navigationTitle("Message Delivery")
        .task(id: self.refreshID) { await self.observeMessages() }
        .confirmationDialog(
            "Discard this saved message?",
            isPresented: Binding(
                get: { self.pendingDiscard != nil },
                set: { if !$0 { self.pendingDiscard = nil } }),
            presenting: self.pendingDiscard)
        { entry in
            Button(role: .destructive) {
                Task { await self.remove(entry) }
            } label: {
                Text("Discard")
                    .font(OpenClawType.body)
            }
        } message: { _ in
            Text("This deletes the saved message from this iPhone.")
                .font(OpenClawType.body)
        }
    }

    private func message(_ entry: OpenClawWatchMessageEntry) -> some View {
        HStack(alignment: .top, spacing: 8) {
            VStack(alignment: .leading, spacing: 6) {
                Text(verbatim: entry.displayText ?? "")
                    .font(OpenClawType.headline)
                    .lineLimit(8)
                    .textSelection(.enabled)
                HStack(spacing: 6) {
                    Circle()
                        .fill(Self.statusColor(entry))
                        .frame(width: 7, height: 7)
                        .accessibilityHidden(true)
                    Text(Self.statusTitle(entry))
                        .font(SettingsType.description)
                        .foregroundStyle(SettingsInk.secondary)
                }
                if let owner = entry.owner, let connection = self.connections.entries.first(where: {
                    GatewayStableIdentifier.matches($0.stableID, owner.gatewayStableID)
                }) {
                    Text(verbatim: self.connections.compactName(for: connection))
                        .font(SettingsType.footnote)
                        .foregroundStyle(SettingsInk.secondary)
                }
                if let context = entry.command?.context {
                    Text(verbatim: "\(context.agentId) · \(context.sessionKey)")
                        .font(SettingsType.footnote)
                        .foregroundStyle(SettingsInk.secondary)
                }
                if let explanation = Self.explanation(entry) {
                    Text(explanation)
                        .font(SettingsType.footnote)
                        .foregroundStyle(SettingsInk.secondary)
                }
                if entry.skippedConflictingCopy {
                    Text("An older copy was different, so this iPhone didn’t send it.")
                        .font(SettingsType.footnote)
                        .foregroundStyle(SettingsInk.secondary)
                }
                if case let .reply(text) = entry.receipt?.terminal?.outcome {
                    DisclosureGroup {
                        Text(verbatim: text)
                            .font(SettingsType.label)
                            .textSelection(.enabled)
                    } label: {
                        Text("Reply")
                            .font(OpenClawType.subheadSemiBold)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Menu {
                if let text = entry.displayText, !text.isEmpty {
                    Button {
                        UIPasteboard.general.string = text
                    } label: {
                        Label("Copy message", systemImage: "doc.on.doc")
                            .font(SettingsType.label)
                    }
                }
                if entry.phase == .needsReview {
                    Button(role: .destructive) {
                        self.pendingDiscard = entry
                    } label: {
                        Label("Discard…", systemImage: "trash")
                            .font(SettingsType.label)
                    }
                    .disabled(self.isUpdating)
                } else if entry.receipt?.terminal != nil {
                    Button {
                        Task { await self.remove(entry) }
                    } label: {
                        Label("Dismiss", systemImage: "xmark")
                            .font(SettingsType.label)
                    }
                    .disabled(self.isUpdating)
                }
            } label: {
                Image(systemName: "ellipsis")
                    .foregroundStyle(.primary)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.borderless)
            .accessibilityLabel("Message actions")
        }
        .padding(.vertical, 6)
    }

    private static func statusColor(_ entry: OpenClawWatchMessageEntry) -> Color {
        switch entry.receipt?.terminal?.outcome {
        case .reply, .forwarded: Color(uiColor: .systemGreen)
        case .uncertain: OpenClawBrand.warn
        case .failed: OpenClawBrand.danger
        default: OpenClawBrand.textTertiary
        }
    }

    static func statusTitle(_ entry: OpenClawWatchMessageEntry) -> String {
        if let terminal = entry.receipt?.terminal {
            switch terminal.outcome {
            case .reply: return String(localized: "Reply saved")
            case .forwarded: return String(localized: "Forwarded")
            case let .failed(code, _):
                if code == "expired" { return String(localized: "Expired") }
                return entry.acceptedRunID == nil ? String(localized: "Not sent") :
                    String(localized: "Run failed")
            case .uncertain: return String(localized: "Delivery uncertain")
            }
        }
        switch entry.phase {
        case .queued: return String(localized: "Queued on iPhone")
        case .sending: return String(localized: "Sending")
        case .accepted: return String(localized: "Accepted")
        case .receiptReady, .received: return String(localized: "Result saved")
        case .needsReview where entry.owner == nil: return String(localized: "Not sent · Original connection unknown")
        case .needsReview where entry.skippedConflictingCopy: return String(localized: "Not sent")
        case .needsReview: return String(localized: "Needs review")
        case .tombstone: return String(localized: "Discarded")
        }
    }

    private static func explanation(_ entry: OpenClawWatchMessageEntry) -> String? {
        if entry.phase == .needsReview, entry.owner != nil, !entry.skippedConflictingCopy {
            return String(
                localized: "Saved by an older app; not sent again. Copy it to Chat to send it.")
        }
        switch entry.receipt?.terminal?.outcome {
        case let .failed(_, message), let .uncertain(message): return message
        default: return nil
        }
    }

    private func observeMessages() async {
        self.notice = nil
        self.entries = []
        self.didLoad = false
        self.connections = self.appModel.loadDisplayedGatewayRegistry()
        do {
            let journal = try await self.appModel.watchMessageJournal()
            try Task.checkCancellation()
            self.journal = journal
            let changes = try await journal.changes()
            for try await entries in changes {
                try Task.checkCancellation()
                self.entries = entries.filter { $0.displayText != nil }
                self.didLoad = true
                self.appModel.clearWatchChatStorageWarning(for: journal)
            }
        } catch {
            guard !Task.isCancelled else { return }
        }
        guard !Task.isCancelled else { return }
        self.journal = nil
        self.entries = []
        self.didLoad = true
        self.notice = String(localized: "Couldn’t load saved Watch messages. Unlock your iPhone and try again.")
    }

    private func remove(_ entry: OpenClawWatchMessageEntry) async {
        guard let journal = self.journal, !self.isUpdating else { return }
        self.isUpdating = true
        defer { self.isUpdating = false }
        do {
            let result = if entry.phase == .needsReview {
                try await journal.discard(id: entry.commandId, exactOwner: entry.owner)
            } else {
                try await journal.dismiss(id: entry.commandId, exactOwner: entry.owner)
            }
            if result == .superseded {
                self.notice = String(localized: "The message changed. Refresh its delivery status before trying again.")
            }
        } catch {
            self
                .notice =
                String(localized: "Couldn’t update the message. Refresh and try again.")
        }
    }
}
