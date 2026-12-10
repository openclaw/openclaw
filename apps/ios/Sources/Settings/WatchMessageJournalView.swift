import OpenClawChatUI
import OpenClawKit
import SwiftUI

struct WatchMessageJournalView: View {
    var recoveringFor: String?
    @Environment(NodeAppModel.self) private var appModel
    @State private var journal: OpenClawWatchMessageJournal?
    @State private var entries: [OpenClawWatchMessageEntry] = []
    @State private var pendingDiscard: (() -> Void)?
    @State private var isUpdating = false
    @State private var didLoad = false
    @State private var notice: String?
    @State private var refreshID = 0

    var body: some View {
        let source = self.appModel.retainedWatchSource
        Form {
            if let warning = self.appModel.watchChatDeliveryWarning {
                Section {
                    Text(warning)
                        .font(OpenClawType.body)
                        .foregroundStyle(OpenClawBrand.warn)
                }
            }
            if let notice = self.notice {
                Section {
                    Text(notice)
                        .font(OpenClawType.body)
                    Button {
                        self.refreshID &+= 1
                    } label: {
                        Text("Try again")
                            .font(OpenClawType.subheadSemiBold)
                    }
                }
            }
            if !self.didLoad {
                ProgressView()
            } else if self.journal != nil {
                let indices = source.legacyImport.messages.indices.filter { index in
                    self.recoveringFor.map { source.concerns($0, at: index) } ?? true
                }
                if !indices.isEmpty {
                    Section {
                        ForEach(indices, id: \.self) { index in
                            let text = source.legacyImport.messages[index].text
                            VStack(alignment: .leading, spacing: 10) {
                                Text(verbatim: text)
                                    .font(OpenClawType.body)
                                    .lineLimit(8)
                                    .textSelection(.enabled)
                                self.messageActions(text: text, discard: {
                                    self.updateSource {
                                        try self.appModel.discardRetainedWatchMessage(in: source, at: index)
                                    }
                                })
                            }
                            .padding(.vertical, 4)
                        }
                    } header: {
                        Text("Unsent older copies").font(OpenClawType.subheadSemiBold)
                    } footer: {
                        Text("Copy the text into Chat to send it, or save it elsewhere before discarding this copy.")
                            .font(OpenClawType.footnote)
                    }
                }
                if let gatewayID = self.recoveringFor, source.hasPromptRoutes(for: gatewayID) {
                    Section {
                        Button {
                            self.updateSource {
                                try self.appModel.removeLegacyWatchPromptRoutes(for: gatewayID, in: source)
                            }
                        } label: {
                            Text("Remove old Watch reply links").font(OpenClawType.body)
                        }
                    } footer: {
                        Text("Older Watch prompts link to this connection. Remove their links before forgetting it.")
                            .font(OpenClawType.footnote)
                    }
                } else if indices.isEmpty, self.recoveringFor != nil {
                    Text("You can forget this connection now.").font(OpenClawType.body)
                } else if indices.isEmpty, self.entries.isEmpty {
                    Text("No saved Watch messages")
                        .font(OpenClawType.body)
                        .foregroundStyle(.secondary)
                }
            }
            if self.recoveringFor == nil {
                ForEach(self.entries) { entry in
                    Section {
                        self.message(entry)
                    }
                }
                Section {
                    Text(
                        """
                        Dismiss hides finished messages; receipts expire after 48 hours. \
                        Messages marked “Needs review” stay until you discard them.
                        """)
                        .font(OpenClawType.footnote)
                        .foregroundStyle(.secondary)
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
        { discard in
            Button(role: .destructive, action: discard) {
                Text("Discard")
                    .font(OpenClawType.body)
            }
        } message: { _ in
            Text("This deletes the saved copy from this iPhone.")
                .font(OpenClawType.body)
        }
    }

    private func message(_ entry: OpenClawWatchMessageEntry) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(Self.statusTitle(entry))
                .font(OpenClawType.subheadSemiBold)
            if let text = entry.displayText, !text.isEmpty {
                Text(verbatim: text)
                    .font(OpenClawType.body)
                    .lineLimit(8)
                    .textSelection(.enabled)
            }
            if let context = entry.command?.context {
                Text(verbatim: "\(context.agentId) · \(context.sessionKey)")
                    .font(OpenClawType.caption)
                    .foregroundStyle(.secondary)
            }
            if let gatewayID = entry.owner?.gatewayStableID {
                Text(verbatim: gatewayID)
                    .font(OpenClawType.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
            }
            if let explanation = Self.explanation(entry) {
                Text(explanation)
                    .font(OpenClawType.caption)
                    .foregroundStyle(.secondary)
            }
            if case let .reply(text) = entry.receipt?.terminal?.outcome {
                DisclosureGroup {
                    Text(verbatim: text)
                        .font(OpenClawType.body)
                        .textSelection(.enabled)
                } label: {
                    Text("Reply")
                        .font(OpenClawType.captionSemiBold)
                }
            }
            self.messageActions(
                text: entry.displayText,
                discard: entry.phase == .needsReview ? { Task { await self.remove(entry) } } : nil,
                dismiss: entry.receipt?.terminal == nil ? nil : { Task { await self.remove(entry) } })
        }
        .padding(.vertical, 4)
    }

    private func messageActions(text: String?, discard: (() -> Void)?, dismiss: (() -> Void)? = nil) -> some View {
        HStack {
            if let text, !text.isEmpty {
                Button {
                    UIPasteboard.general.string = text
                } label: {
                    Label("Copy message", systemImage: "doc.on.doc")
                        .font(OpenClawType.captionSemiBold)
                }
            }
            Spacer()
            if let discard {
                Button(role: .destructive) {
                    self.pendingDiscard = discard
                } label: {
                    Label("Discard…", systemImage: "trash")
                        .font(OpenClawType.captionSemiBold)
                }
                .disabled(self.isUpdating)
            } else if let dismiss {
                Button(action: dismiss) {
                    Label("Dismiss", systemImage: "xmark")
                        .font(OpenClawType.captionSemiBold)
                }
                .disabled(self.isUpdating)
            }
        }
        .buttonStyle(.borderless)
    }

    private func updateSource(_ change: () throws -> Bool) {
        do {
            if try !change() {
                self.notice = String(localized: "The message changed. Refresh its delivery status before trying again.")
            }
        } catch {
            self.notice = String(localized: "Couldn’t update the message. Refresh and try again.")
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
        case .needsReview: return String(localized: "Needs review")
        case .tombstone: return String(localized: "Discarded")
        }
    }

    private static func explanation(_ entry: OpenClawWatchMessageEntry) -> String? {
        if entry.phase == .needsReview {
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
        do {
            let journal = try await self.appModel.refreshWatchMessageJournal()
            try Task.checkCancellation()
            self.journal = journal
            let changes = try await journal.changes()
            for try await entries in changes {
                try Task.checkCancellation()
                self.entries = entries.filter { $0.displayText != nil }
                self.didLoad = true
                self.appModel.clearWatchChatStorageWarning(for: journal)
            }
        } catch let error as OpenClawWatchChatDeliveryError {
            guard !Task.isCancelled else { return }
            self.notice = error.message
        } catch {
            guard !Task.isCancelled else { return }
        }
        guard !Task.isCancelled else { return }
        self.journal = nil
        self.entries = []
        self.didLoad = true
        if self.notice == nil {
            self.notice = String(localized: "Couldn’t load saved Watch messages. Unlock your iPhone and try again.")
        }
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
