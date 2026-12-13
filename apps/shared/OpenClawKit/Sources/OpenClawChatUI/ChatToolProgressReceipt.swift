#if os(iOS)
import OpenClawKit
import SwiftUI

enum ChatToolProgressReceipt: Equatable {
    case updating
    case updated(completed: Int, total: Int)
    case note
    case cleared
    case failed
    case skipped

    @MainActor
    init?(state: ChatToolActivityItem.State, arguments: [String: AnyCodable]?, details: AnyCodable?, text: String?) {
        switch state {
        case .running: self = .updating
        case .failed: self = .failed
        case .skipped: self = .skipped
        case .blocked, .unavailable: return nil
        case .finished:
            let result = details?.dictionaryValue ?? ChatToolActivity.jsonObject(text)
            if result?["revision"]?.value is NSNull {
                self = .cleared
            } else if let counts = result?["steps"]?.dictionaryValue {
                guard let completed = counts["completed"]?.intValue, let total = counts["total"]?.intValue,
                      total > 0, (0...total).contains(completed) else { return nil }
                self = .updated(completed: completed, total: total)
            } else if result?["revision"]?.intValue != nil, result?["steps"]?.value is NSNull {
                self = .note
            } else if let arguments {
                let steps = OpenClawChatViewModel.parseLegacyProgressCardSteps(arguments["plan"])
                guard steps.count == (arguments["plan"]?.arrayValue?.count ?? 0) else { return nil }
                if !steps.isEmpty {
                    self = .updated(completed: steps.count(where: { $0.status == .completed }), total: steps.count)
                } else if ChatPayloadDecoding.trimmedNonEmptyString(arguments["markdown"]?.stringValue) != nil {
                    self = .note
                } else if arguments["plan"]?.arrayValue?.isEmpty == true || arguments["markdown"]?.stringValue != nil {
                    self = .cleared
                } else {
                    return nil
                }
            } else {
                return nil
            }
        }
    }

    var title: String {
        switch self {
        case .updating: String(localized: "Updating progress")
        case .updated: String(localized: "Updated progress")
        case .note: String(localized: "Updated progress note")
        case .cleared: String(localized: "Cleared progress")
        case .failed, .skipped: String(localized: "Update progress")
        }
    }

    var status: String? {
        switch self {
        case let .updated(completed, total):
            String(format: String(localized: "%lld of %lld"), Int64(completed), Int64(total))
        case .failed: String(localized: ChatToolActivityItem.State.failed.title)
        case .skipped: String(localized: ChatToolActivityItem.State.skipped.title)
        default: nil
        }
    }

    var opensProgress: Bool {
        switch self {
        case .updated, .note: true
        default: false
        }
    }
}

struct ChatToolProgressRow: View {
    let item: ChatToolActivityItem
    let receipt: ChatToolProgressReceipt
    @Environment(OpenClawChatViewModel.self) private var model: OpenClawChatViewModel?
    @Environment(\.openClawActivitySheet) private var activitySheet
    @Environment(\.openClawOpenToolSheet) private var openToolSheet

    var body: some View {
        let opensProgress = self.receipt.opensProgress && self.activitySheet != nil && self.model?.progressCard != nil
        Button {
            if opensProgress {
                self.activitySheet?.wrappedValue = .progress
            } else {
                self.openToolSheet?([self.item])
            }
        } label: {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                ChatToolRowLabel(asset: "listChecks", disclosure: opensProgress ? .zero : nil) {
                    if self.receipt == .updating {
                        Text(verbatim: self.receipt.title).chatTextShimmer(true)
                    } else {
                        Text(verbatim: self.receipt.title)
                    }
                }
                if let status = self.receipt.status {
                    HStack(alignment: .firstTextBaseline, spacing: 4) {
                        if self.receipt == .failed {
                            Image(systemName: "exclamationmark.circle")
                                .font(OpenClawChatTypography.caption)
                                .accessibilityHidden(true)
                        }
                        Text(verbatim: status).font(OpenClawChatTypography.footnote)
                    }
                    .foregroundStyle(Color(uiColor: .secondaryLabel))
                    .layoutPriority(1)
                }
            }
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("chat-tool-activity-\(self.item.id)")
    }
}
#endif
