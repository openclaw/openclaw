import OpenClawChatUI
import OpenClawKit
import OpenClawProtocol
import SwiftUI

struct ChatChangesAvailability: Hashable {
    let target: OpenClawChatSessionTarget
    let gatewayID: String?
    let presentationID: UUID

    @MainActor func check(in app: NodeAppModel) async -> Bool {
        if app.isLocalChatFixtureEnabled {
            return ScreenshotFixtureMode.checkoutSummary(for: self.target.sessionKey) != nil
        }
        guard let gatewayID, let route = await app.operatorSession.currentRoute(ifGatewayID: gatewayID) else {
            return false
        }
        return await app.operatorSession.supportsServerMethod("sessions.diff", ifCurrentRoute: route) == true
    }
}

struct ChatChangesRead: Hashable {
    enum Outcome {
        case loaded(SessionsDiffResult)
        case failed
    }

    let target: OpenClawChatSessionTarget
    let gatewayID: String?

    @MainActor func load(in app: NodeAppModel) async -> Outcome {
        let gateway = app.operatorSession
        guard app.isOperatorGatewayConnected, let gatewayID,
              let route = await gateway.currentRoute(ifGatewayID: gatewayID)
        else { return .failed }
        let params = SessionsDiffParams(
            sessionkey: self.target.sessionKey, agentid: self.target.agentID, scope: .uncommitted, poll: true)
        guard let bytes = try? JSONEncoder().encode(params),
              let json = String(bytes: bytes, encoding: .utf8) else { return .failed }
        let deadline = NativeTimeouts.overrideMilliseconds("ios.chat.diff")
            .map { Date().addingTimeInterval(Double($0) / 1000) }
        var attempt = 0
        while deadline.map({ $0.timeIntervalSinceNow > 0 }) ?? (attempt < 10) {
            attempt += 1
            let remainingMs = deadline.map { max(1, Int(ceil($0.timeIntervalSinceNow * 1000))) }
            guard let data = try? await gateway.request(
                method: "sessions.diff",
                paramsJSON: json,
                timeoutMilliseconds: remainingMs,
                ifCurrentRoute: route),
                let result = try? await GatewayPayloadDecoding.decode(SessionsDiffResult.self, from: data)
            else { return .failed }
            guard result.computing == true else {
                return result.unavailablereason == nil ? .loaded(result) : .failed
            }
            try? await Task.sleep(for: .seconds(max(0, min(1, deadline?.timeIntervalSinceNow ?? 1))))
            if Task.isCancelled { return .failed }
        }
        return .failed
    }
}

struct ChatDiffLine: Identifiable, Equatable {
    enum Kind { case add, del, ctx, skip }

    let id: Int
    let kind: Kind
    let number: Int?
    let text: String
    var changed: Range<String.Index>?
}

enum ChatUnifiedDiff {
    static func lines(_ patch: String) -> [ChatDiffLine] {
        var lines: [ChatDiffLine] = []
        var oldLine = 0
        var newLine = 0
        var seenHunk = false
        var rows = patch.utf8.split(separator: UInt8(ascii: "\n"), omittingEmptySubsequences: false).map { row in
            let text = String(bytes: row, encoding: .utf8) ?? ""
            return text.hasSuffix("\r") ? String(text.dropLast()) : text
        }
        if rows.last?.isEmpty == true { rows.removeLast() }
        for raw in rows {
            if raw.hasPrefix("@@") {
                let (oldStart, newStart) = self.hunkStarts(raw)
                if seenHunk, newStart > newLine {
                    lines.append(ChatDiffLine(id: lines.count, kind: .skip, number: newStart - newLine, text: ""))
                }
                oldLine = oldStart
                newLine = newStart
                seenHunk = true
                continue
            }
            guard seenHunk, !raw.hasPrefix("\\") else { continue }
            if raw.hasPrefix("+") {
                lines.append(ChatDiffLine(id: lines.count, kind: .add, number: newLine, text: String(raw.dropFirst())))
                newLine += 1
            } else if raw.hasPrefix("-") {
                lines.append(ChatDiffLine(id: lines.count, kind: .del, number: oldLine, text: String(raw.dropFirst())))
                oldLine += 1
            } else if raw.hasPrefix(" ") || raw.isEmpty {
                lines.append(ChatDiffLine(id: lines.count, kind: .ctx, number: newLine, text: String(raw.dropFirst())))
                oldLine += 1
                newLine += 1
            }
        }
        return self.markChanges(lines)
    }

    private static func hunkStarts(_ header: String) -> (Int, Int) {
        let parts = header.split(separator: " ")
        func start(_ prefix: Character) -> Int {
            guard let part = parts.first(where: { $0.first == prefix }) else { return 1 }
            let range = part.dropFirst().split(separator: ",")
            let first = Int(range.first ?? "") ?? 1
            return range.count > 1 && Int(range[1]) == 0 ? first + 1 : first
        }
        return (start("-"), start("+"))
    }

    private static func markChanges(_ input: [ChatDiffLine]) -> [ChatDiffLine] {
        var lines = input
        var index = 0
        while index < lines.count {
            guard lines[index].kind == .del else {
                index += 1
                continue
            }
            let delStart = index
            while index < lines.count, lines[index].kind == .del {
                index += 1
            }
            let addStart = index
            while index < lines.count, lines[index].kind == .add {
                index += 1
            }
            guard index - addStart == addStart - delStart else { continue }
            for offset in 0..<(addStart - delStart) {
                let old = lines[delStart + offset].text
                let new = lines[addStart + offset].text
                lines[delStart + offset].changed = self.changedRange(in: old, against: new)
                lines[addStart + offset].changed = self.changedRange(in: new, against: old)
            }
        }
        return lines
    }

    private static func changedRange(in text: String, against other: String) -> Range<String.Index>? {
        let prefix = zip(text, other).prefix { $0 == $1 }.count
        let suffix = zip(text.dropFirst(prefix).reversed(), other.dropFirst(prefix).reversed())
            .prefix { $0 == $1 }.count
        let lower = text.index(text.startIndex, offsetBy: prefix)
        let upper = text.index(text.endIndex, offsetBy: -suffix)
        guard lower < upper, prefix + suffix > 0 else { return nil }
        return lower..<upper
    }
}

struct ChatChangesSheet: View {
    let read: ChatChangesRead
    @Environment(NodeAppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var outcome: ChatChangesRead.Outcome?
    @State private var attempt = 0
    @State private var shownFile: Int?

    private var result: SessionsDiffResult? {
        if case let .loaded(result) = self.outcome { return result }
        return nil
    }

    var body: some View {
        NavigationStack {
            Group {
                switch self.outcome {
                case .none:
                    ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
                case .failed:
                    ContentUnavailableView {
                        Label {
                            Text("Couldn’t Load Changes").font(OpenClawType.headline)
                        } icon: { Image(systemName: "arrow.triangle.branch") }
                    } actions: {
                        Button {
                            self.outcome = nil
                            self.attempt += 1
                        } label: { Text("Try Again").font(OpenClawType.subheadMedium) }
                            .buttonStyle(.bordered)
                    }
                case let .loaded(result) where result.files.isEmpty && result.truncated != true:
                    List {}
                        .overlay {
                            ContentUnavailableView {
                                Label {
                                    Text("No Changes Yet").font(OpenClawType.headline)
                                } icon: { Image(systemName: "arrow.triangle.branch") }
                            }
                        }
                        .refreshable { await self.reload() }
                case let .loaded(result):
                    List {
                        Section {
                            ForEach(Array(result.files.enumerated()), id: \.offset) { index, file in
                                Button { self.shownFile = index } label: { self.fileRow(file) }
                                    .buttonStyle(.plain)
                            }
                        } footer: {
                            if result.truncated == true {
                                Text("This view doesn’t show all changes.").font(OpenClawType.footnote)
                            }
                        }
                    }
                    .listStyle(.insetGrouped)
                    .refreshable { await self.reload() }
                }
            }
            .navigationDestination(item: self.$shownFile) { index in
                if let files = self.result?.files, files.indices.contains(index) {
                    ChatChangeFilePage(files: files, index: index)
                }
            }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .principal) {
                    VStack(spacing: 1) {
                        Text("Changes").font(OpenClawType.headline)
                        if let result, !result.files.isEmpty {
                            HStack(spacing: 4) {
                                Text(verbatim: String(format: String(localized: "%lld files"), result.files.count))
                                Text(verbatim: "·")
                                OpenClawChatLineCounts(additions: result.additions, deletions: result.deletions)
                            }
                            .font(OpenClawType.caption).foregroundStyle(.secondary)
                        }
                    }.accessibilityElement(children: .combine)
                }
                OpenClawSheetCloseItem(identifier: "chat-changes-sheet-close") { self.dismiss() }
            }
        }
        .tint(.primary)
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .accessibilityIdentifier("chat-changes-sheet")
        .task(id: self.attempt) { await self.reload() }
    }

    private func reload() async {
        let outcome = await self.read.load(in: self.app)
        guard !Task.isCancelled else { return }
        self.outcome = outcome
    }

    private func fileRow(_ file: SessionDiffFile) -> some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: (file.path as NSString).lastPathComponent).font(OpenClawType.mono)
                    .lineLimit(1).truncationMode(.middle)
                let folder = (file.path as NSString).deletingLastPathComponent
                if !folder.isEmpty {
                    Text(verbatim: folder).font(OpenClawType.footnote).foregroundStyle(.secondary)
                        .lineLimit(1).truncationMode(.middle)
                }
            }
            Spacer(minLength: 8)
            OpenClawChatLineCounts(additions: file.additions, deletions: file.deletions)
                .font(OpenClawType.footnote)
            Image(systemName: "chevron.forward").font(OpenClawType.footnote).foregroundStyle(.tertiary)
                .accessibilityHidden(true)
        }
        .contentShape(.rect)
        .accessibilityElement(children: .combine)
    }
}

struct ChatChangeFilePage: View {
    let files: [SessionDiffFile]
    @State var index: Int

    private var file: SessionDiffFile {
        self.files[self.index]
    }

    var body: some View {
        let lines = self.file.patch.map(ChatUnifiedDiff.lines) ?? []
        ScrollView {
            Group {
                if self.file.binary == true {
                    self.note(String(localized: "Binary file"))
                } else if lines.isEmpty {
                    self.note(String(localized: "No preview for this file"))
                } else {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        ForEach(lines) { self.line($0) }
                    }
                    .padding(.vertical, 10)
                    .background(OpenClawBrand.surfaceRaised, in: .rect(cornerRadius: 20))
                }
            }
            .padding(.horizontal, 16).padding(.top, 8).padding(.bottom, 80)
            if self.file.truncated == true {
                Text("This diff is truncated.").font(OpenClawType.footnote).foregroundStyle(.secondary)
            }
        }
        .id(self.index)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                VStack(spacing: 1) {
                    Text(verbatim: (self.file.path as NSString).lastPathComponent).font(OpenClawType.headline)
                        .lineLimit(1).truncationMode(.middle)
                    HStack(spacing: 4) {
                        let folder = (self.file.path as NSString).deletingLastPathComponent
                        if !folder.isEmpty {
                            Text(verbatim: folder).lineLimit(1).truncationMode(.middle)
                            Text(verbatim: "·")
                        }
                        OpenClawChatLineCounts(additions: self.file.additions, deletions: self.file.deletions)
                    }
                    .font(OpenClawType.caption).foregroundStyle(.secondary)
                }.accessibilityElement(children: .combine)
            }
        }
        .safeAreaInset(edge: .bottom) {
            if self.files.count > 1 { self.pager }
        }
    }

    private var pager: some View {
        HStack(spacing: 4) {
            Button { self.index -= 1 } label: { Image(systemName: "chevron.left").frame(width: 36, height: 36) }
                .disabled(self.index == 0)
                .accessibilityLabel(Text("Previous file"))
            Text(verbatim: String(format: String(localized: "%lld of %lld"), self.index + 1, self.files.count))
                .font(OpenClawType.subheadMedium).monospacedDigit()
            Button { self.index += 1 } label: { Image(systemName: "chevron.right").frame(width: 36, height: 36) }
                .disabled(self.index >= self.files.count - 1)
                .accessibilityLabel(Text("Next file"))
        }
        .padding(.horizontal, 6).padding(.vertical, 4)
        .glassEffect(.regular.interactive(), in: Capsule())
        .padding(.bottom, 8)
    }

    private func note(_ text: String) -> some View {
        Text(verbatim: text).font(OpenClawType.body).foregroundStyle(.secondary)
            .frame(maxWidth: .infinity, minHeight: 120)
            .background(OpenClawBrand.surfaceRaised, in: .rect(cornerRadius: 20))
    }

    @ViewBuilder private func line(_ line: ChatDiffLine) -> some View {
        if line.kind == .skip {
            HStack(spacing: 8) {
                Image(systemName: "chevron.up.chevron.down").font(OpenClawType.caption).accessibilityHidden(true)
                Text(verbatim: String(format: String(localized: "%lld lines"), line.number ?? 0))
            }
            .font(OpenClawType.footnote).foregroundStyle(.secondary)
            .padding(.horizontal, 12).padding(.vertical, 7).frame(maxWidth: .infinity, alignment: .leading)
            .overlay(alignment: .top) { Divider() }.overlay(alignment: .bottom) { Divider() }
            .padding(.vertical, 8)
        } else {
            HStack(alignment: .firstTextBaseline, spacing: 0) {
                Text(verbatim: line.number.map(String.init) ?? "").foregroundStyle(.tertiary)
                    .frame(width: 34, alignment: .trailing).accessibilityHidden(true)
                Text(verbatim: line.kind == .add ? "+" : line.kind == .del ? "\u{2212}" : "")
                    .fontWeight(.semibold)
                    .foregroundStyle(line.kind == .add ? OpenClawBrand.ok : OpenClawBrand.danger)
                    .frame(width: 22)
                Text(self.highlighted(line)).frame(maxWidth: .infinity, alignment: .leading)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .font(OpenClawType.monoFootnote)
            .padding(.trailing, 14).padding(.vertical, 1)
            .background(self.background(line.kind))
        }
    }

    private func highlighted(_ line: ChatDiffLine) -> AttributedString {
        guard let changed = line.changed else { return AttributedString(line.text) }
        var middle = AttributedString(String(line.text[changed]))
        middle.backgroundColor = (line.kind == .add ? OpenClawBrand.ok : OpenClawBrand.danger).opacity(0.24)
        return AttributedString(String(line.text[..<changed.lowerBound])) + middle +
            AttributedString(String(line.text[changed.upperBound...]))
    }

    private func background(_ kind: ChatDiffLine.Kind) -> Color {
        switch kind {
        case .add: OpenClawBrand.ok.opacity(0.12)
        case .del: OpenClawBrand.danger.opacity(0.12)
        case .ctx, .skip: .clear
        }
    }
}
