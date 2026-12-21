#if os(iOS)
import SwiftUI
import UIKit

struct ChatImageComment {
    struct Failure: LocalizedError {
        let message: String
        var errorDescription: String? {
            self.message
        }
    }

    let dictation: OpenClawChatDictationControl?
    let send: @MainActor (String, OpenClawPendingAttachment) async throws -> Void
}

extension EnvironmentValues {
    @Entry var imageComment: ChatImageComment?
}

struct ChatImageViewerFooter: View {
    @Bindable var chrome: ChatImageViewerChrome
    let comment: ChatImageComment?
    let loadVisible: @MainActor ([Int]) async -> Void
    let submit: @MainActor (String) async throws -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @FocusState private var focused: Bool
    @State private var dictationTask: Task<Void, Never>?
    @State private var failure: String?

    var body: some View {
        ZStack(alignment: .trailing) {
            if self.chrome.commentOpen {
                self.field
                    .padding(.horizontal, 16)
                    .transition(.opacity)
            } else {
                if !self.chrome.strip.isEmpty {
                    ChatImageViewerFilmstrip(chrome: self.chrome, loadVisible: self.loadVisible)
                        .padding(.horizontal, self.comment == nil ? 0 : 52)
                }
                if self.comment != nil {
                    Button {
                        self.chrome.commentOpen = true
                    } label: {
                        Image(systemName: "text.bubble")
                            .font(.system(size: 18, weight: .medium))
                            .frame(width: 44, height: 44)
                            .contentShape(Circle())
                    }
                    .buttonStyle(.plain)
                    .modifier(ChatImageViewerGlass())
                    .padding(.trailing, 16)
                    .accessibilityLabel(String(localized: "Comment"))
                    .accessibilityIdentifier("chat-image-comment-open")
                }
            }
        }
        .foregroundStyle(OpenClawChatTheme.assistantText)
        .frame(maxWidth: .infinity, minHeight: 60, alignment: .trailing)
        .animation(self.reduceMotion ? nil : .easeOut(duration: 0.18), value: self.chrome.commentOpen)
        .onChange(of: self.chrome.commentOpen) { _, open in self.chrome.editingChanged(open) }
        .onChange(of: self.focused) { _, focused in
            if !focused, self.chrome.commentText.isEmpty, self.dictationTask == nil, !self.chrome.submittingComment {
                self.chrome.commentOpen = false
            }
        }
        .onDisappear {
            if let dictationTask {
                dictationTask.cancel()
                self.comment?.dictation?.cancel()
            }
        }
        .alert(Text(self.failure ?? ""), isPresented: Binding(
            get: { self.failure != nil }, set: { if !$0 { self.failure = nil } }))
        {
            Button(role: .cancel) { self.failure = nil } label: { Text("OK").font(OpenClawChatTypography.body) }
        }
    }

    private var field: some View {
        HStack(spacing: 0) {
            TextField(
                text: self.$chrome.commentText,
                prompt: Text("Comment")
                    .font(OpenClawChatTypography.body).foregroundStyle(OpenClawChatTheme.muted),
                axis: .vertical)
            {
                Text("Comment").font(OpenClawChatTypography.body)
            }
            .font(OpenClawChatTypography.body)
            .lineLimit(1...4)
            .focused(self.$focused)
            .accessibilityIdentifier("chat-image-comment-field")
            .task { self.focused = true }
            if let control = self.comment?.dictation, control.isAvailable {
                Button {
                    if self.dictationTask != nil {
                        control.finish()
                        return
                    }
                    self.dictationTask = Task {
                        defer { self.dictationTask = nil }
                        do {
                            if let text = try await control.start(), !Task.isCancelled {
                                self.chrome.commentText = OpenClawChatComposerDraft.appending(
                                    text,
                                    to: self.chrome.commentText)
                            }
                        } catch { if !Task.isCancelled { self.failure = error.localizedDescription } }
                    }
                } label: {
                    Group {
                        if self.dictationTask == nil {
                            ChatComposerMicSymbol.image()
                        } else {
                            Image(systemName: "stop.fill")
                        }
                    }
                    .font(OpenClawChatTypography.composerMicGlyph)
                    .frame(width: 44, height: 44)
                }
                .accessibilityLabel(self.dictationTask == nil ? Text("Dictate message") : Text("Stop dictation"))
            }
            if !self.chrome.commentText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Button {
                    guard !self.chrome.submittingComment else { return }
                    self.chrome.submittingComment = true
                    Task {
                        defer { self.chrome.submittingComment = false }
                        do {
                            try await self.submit(self.chrome.commentText)
                        } catch {
                            self.failure = error.localizedDescription
                        }
                    }
                } label: {
                    ZStack {
                        Circle()
                            .fill(Color(uiColor: OpenClawNativePalette.color(
                                .primary,
                                fallback: UIColor(OpenClawChatTheme.accent))))
                            .frame(width: 32, height: 32)
                        if self.chrome.submittingComment {
                            ProgressView().tint(OpenClawNativePalette.primaryForeground)
                        } else {
                            Image(systemName: "arrow.up").font(.system(size: 16, weight: .bold))
                                .foregroundStyle(OpenClawNativePalette.primaryForeground)
                        }
                    }
                    .frame(width: 44, height: 44)
                }
                .disabled(self.dictationTask != nil)
                .accessibilityLabel(Text("Send"))
                .accessibilityIdentifier("chat-image-comment-send")
            }
        }
        .disabled(self.chrome.submittingComment)
        .buttonStyle(.plain)
        .padding(.leading, 16)
        .padding(.trailing, 4)
        .frame(minHeight: 46)
        .background {
            if #available(iOS 26, *) {
                Capsule().fill(.clear).glassEffect(.regular, in: .capsule)
            } else {
                Capsule().fill(.regularMaterial)
            }
        }
    }
}
#endif
