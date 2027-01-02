#if os(iOS)
import OpenClawKit
import SwiftUI

struct ChatRunFailure: Hashable {
    struct Attempt: Hashable {
        let runID: String
        let summary: String
        let title: String?
        let provider: String?
        let reason: String?
        let recoveries: [String]

        init?(_ message: OpenClawChatMessage) {
            guard message.role == "custom", message.customType == "run-failed-before-reply",
                  let notice = message.runFailureNotice?.dictionaryValue,
                  let runID = ChatPayloadDecoding.trimmedNonEmptyString(notice["runId"]?.stringValue),
                  let summary = ChatPayloadDecoding.trimmedNonEmptyString(notice["summary"]?.stringValue)
            else { return nil }
            self.runID = runID
            self.summary = summary
            let presentation = notice["presentation"]?.dictionaryValue
            let isTitle = notice["summaryAsTitle"]?.boolValue == true
            self.title = Self.title(presentation?["title"]?.stringValue ?? (isTitle ? summary : nil))
            let cause = notice["cause"]?.dictionaryValue
            self.provider = ChatPayloadDecoding.trimmedNonEmptyString(cause?["provider"]?.stringValue)
            self.reason = self.provider == nil ? nil : cause?["failoverReason"]?.stringValue
            let named = presentation?["recoveries"]?.arrayValue?.compactMap(\.stringValue)
            self.recoveries = switch self.reason {
            case _ where isTitle && named != nil: named ?? []
            case "billing", "rate_limit", "model_not_found", "route_unavailable": ["choose_model"]
            case "auth", "auth_permanent", "context_overflow", "session_expired", "tls_certificate": []
            default:
                named ?? (cause != nil || presentation == nil && !isTitle ? ["retry"] : [])
            }
        }

        private static func title(_ text: String?) -> String? {
            guard let text = text?
                .trimmingCharacters(in: CharacterSet(charactersIn: "⚠️").union(.whitespacesAndNewlines))
            else { return nil }
            var sentence: String?
            text.enumerateSubstrings(in: text.startIndex..., options: .bySentences) { first, _, _, stop in
                sentence = first?.trimmingCharacters(in: CharacterSet(charactersIn: ".").union(.whitespacesAndNewlines))
                stop = true
            }
            return sentence.flatMap { $0.isEmpty || $0.count > 120 ? nil : $0 }
        }
    }

    static let stripID = "reply-failure"
    static let receiptStripID = "reply-failure-receipt"
    static let continuationRequest =
        "Continue from where you stopped. Check which actions already completed before retrying anything."
    let latest: Attempt
    let summaries: [String]

    init?(_ messages: [OpenClawChatMessage]) {
        guard let last = messages.last, let latest = Attempt(last) else { return nil }
        self.latest = latest
        var seen: Set = [latest.runID]
        var summaries = [latest.summary]
        for message in messages.dropLast().reversed() {
            guard let previous = Attempt(message) else { break }
            if seen.insert(previous.runID).inserted {
                summaries.append(previous.summary)
            }
        }
        self.summaries = summaries.reversed()
    }

    var needsSignIn: Bool {
        self.latest.reason == "auth" || self.latest.reason == "auth_permanent"
    }

    var title: String {
        if self.needsSignIn, let provider = self.latest.provider {
            return String(
                format: String(localized: "%@ sign-in failed"),
                ChatModelPickerStore.providerDisplayName(provider))
        }
        switch self.latest.reason {
        case "rate_limit": return String(localized: "Rate limit reached")
        case "billing": return String(localized: "Provider billing problem")
        default:
            if self.summaries.count > 1 {
                return String(format: String(localized: "%lld replies failed"), self.summaries.count)
            }
            return self.latest.title ?? String(localized: "Couldn’t finish this reply")
        }
    }
}

extension OpenClawChatViewModel {
    var replyFailure: ChatRunFailure? {
        guard let failure = ChatRunFailure(self.messages), failure.latest.runID != self.resolvedFailureRunID
        else { return nil }
        return failure
    }

    func canRetry(_ failure: ChatRunFailure) -> Bool {
        failure.summaries.count == 1 && failure.latest.recoveries.contains("retry") &&
            self.healthOK && !self.hasBlockingRunActivity && self.canSendSeparately
    }

    func retryFailedReply(runID: String) async {
        guard let failure = self.replyFailure, failure.latest.runID == runID, self.canRetry(failure) else { return }
        _ = await self.sendSeparately(
            nil,
            text: ChatRunFailure.continuationRequest,
            in: self.currentSessionSnapshot())
    }

    func resolveSignInFailure(provider: String) {
        guard let failure = self.replyFailure, failure.needsSignIn, failure.latest.provider == provider else { return }
        self.resolvedFailureRunID = failure.latest.runID
    }

    func showFailedReply(runID: String) {
        if let previous = self.messages.last.flatMap(ChatRunFailure.Attempt.init) {
            guard previous.runID != runID else { return }
            self.resolvedFailureRunID = previous.runID
        }
        self.statusStrip.clear(ChatRunFailure.receiptStripID)
        self.statusStrip.post(OpenClawChatStatus(
            id: ChatRunFailure.stripID,
            priority: OpenClawChatStatusPriority.runBlocked - 1,
            text: String(localized: "Couldn’t finish this reply"),
            tone: .error,
            clearing: .onSend))
    }
}

struct ChatRunFailureDetails: View {
    let failure: ChatRunFailure
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        let text = self.failure.summaries.joined(separator: "\n\n")
        NavigationStack {
            ScrollView {
                ChatSection(self.failure.summaries.count == 1 ? "Error" : "Errors") {
                    ChatCopyButton(text: text, label: "Copy error", symbolSize: 15).padding(.trailing, -14)
                } content: {
                    Text(verbatim: text)
                        .textSelection(.enabled)
                        .chatReadingText()
                        .chatSectionSurface()
                }
                .padding(20)
            }
            .navigationTitle(Text(verbatim: self.failure.title))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { OpenClawSheetCloseItem(identifier: "chat-run-failure-close") { self.dismiss() } }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationBackground(Color(uiColor: .systemGroupedBackground))
    }
}
#endif
