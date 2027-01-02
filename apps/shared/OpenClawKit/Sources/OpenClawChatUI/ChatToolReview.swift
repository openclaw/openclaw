import OpenClawKit
import SwiftUI

struct ChatToolReview: Hashable, Sendable, Identifiable {
    enum Status: String, Sendable {
        case reviewing = "in_progress"
        case approved, denied
        case timedOut = "timed_out"
        case aborted

        /// The reviewer did not let the call run: it was denied, or the review ended without a decision.
        var isRefusal: Bool {
            switch self {
            case .denied, .timedOut, .aborted: true
            case .reviewing, .approved: false
            }
        }
    }

    static let limit = 16
    let id: String
    let label: String
    let status: Status
    let risk: String?
    let authorization: String?
    let rationale: String?

    init?(_ value: AnyCodable) {
        guard let fields = value.dictionaryValue else { return nil }
        func text(_ key: String) -> String? {
            ChatPayloadDecoding.trimmedNonEmptyString(fields[key]?.stringValue)
        }
        guard let id = text("id"), let label = text("label"),
              let status = text("status").flatMap(Status.init(rawValue:)) else { return nil }
        self.id = id
        self.label = label
        self.status = status
        self.risk = text("riskLevel")
        self.authorization = text("userAuthorization")
        self.rationale = text("rationale")
    }

    static func read(_ details: AnyCodable?) -> [Self] {
        details?.dictionaryValue?["approvalReviews"]?.arrayValue?.suffix(self.limit).compactMap(Self.init) ?? []
    }
}

#if os(iOS)
extension ChatToolReview.Status {
    var title: LocalizedStringResource {
        switch self {
        case .reviewing: "Reviewing"
        case .approved: "Allowed"
        case .denied: "Denied"
        case .timedOut, .aborted: "Review"
        }
    }

    var outcome: LocalizedStringResource? {
        switch self {
        case .timedOut: "Timed out"
        case .aborted: "Stopped"
        default: nil
        }
    }

    var icon: String {
        switch self {
        case .reviewing: "shieldQuestion"
        case .approved: "shieldCheck"
        case .denied, .timedOut, .aborted: "shieldX"
        }
    }

    var tint: Color {
        switch self {
        case .reviewing, .aborted: OpenClawChatTheme.muted
        case .approved: OpenClawChatTheme.success
        case .denied: OpenClawChatTheme.danger
        case .timedOut: OpenClawChatTheme.warning
        }
    }
}

extension ChatToolActivityItem {
    var reviews: [ChatToolReview] {
        let recorded = ChatToolReview.read(self.details ?? self.outcomeDetails)
        return recorded.isEmpty ? self.liveReviews : recorded
    }

    var reviewStatus: ChatToolReview.Status? {
        let reviews = self.reviews
        return reviews.last(where: \.status.isRefusal)?.status ??
            reviews.last(where: { $0.status == .reviewing })?.status ?? reviews.last?.status
    }
}

struct ChatToolReviewLabel: View {
    let item: ChatToolActivityItem
    let status: ChatToolReview.Status
    let attempts: Int

    var body: some View {
        ChatToolRowLabel(asset: self.status.icon, iconTint: self.status.tint, disclosure: .zero) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(self.status.title)
                if let command = self.item.commandPreview {
                    Text(verbatim: command)
                        .font(OpenClawChatTypography.mono(size: 14, relativeTo: .footnote))
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .layoutPriority(-1)
                }
                if let outcome = self.status.outcome {
                    Text(outcome).font(OpenClawChatTypography.footnote)
                }
                if self.attempts > 1 || (self.status == .approved && self.item.isError),
                   let result = self.item.trailingStatus(attempts: self.attempts)
                {
                    Text(verbatim: result).font(OpenClawChatTypography.footnote)
                }
            }
            .chatTextShimmer(self.status == .reviewing)
        }
    }
}

struct ChatToolReviewSections: View {
    let reviews: [ChatToolReview]

    var body: some View {
        ForEach(self.reviews) { review in
            ChatSection("Review") {
                VStack(alignment: .leading, spacing: 0) {
                    self.field("Reviewer", value: review.label)
                    if let risk = review.risk {
                        Divider().padding(.leading, 18)
                        self.field("Risk", value: risk)
                    }
                    if let authorization = review.authorization {
                        Divider().padding(.leading, 18)
                        self.field("Authorization", value: authorization)
                    }
                }
                .chatSectionSurface()
            }
            if let rationale = review.rationale {
                ChatSection("Rationale") {
                    Text(verbatim: rationale)
                        .textSelection(.enabled)
                        .chatReadingText()
                        .chatSectionSurface()
                }
            }
        }
    }

    private func field(_ title: LocalizedStringKey, value: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(title).font(OpenClawChatTypography.settingsBody)
            Text(verbatim: value).font(OpenClawChatTypography.settingsBody).foregroundStyle(.secondary)
        }
        .chatReadingText()
        .accessibilityElement(children: .combine)
    }
}
#endif
