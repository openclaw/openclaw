import OpenClawProtocol
import SwiftUI

/// A presentation projection of a canonical question, not another request or completion owner.
public struct OpenClawQuestionDesktopHandoff: Identifiable, Hashable, Sendable {
    public let requestID: String
    public let questionID: String
    public let sessionKey: String
    public let runID: String?
    public let sourceID: String

    public var id: String {
        self.requestID + "/" + self.questionID
    }

    init?(record: QuestionRecord, question: Question) {
        // Inline schema objects are dictionaries in the generated Swift protocol. Decode once here.
        guard let desktop = question.desktop,
              let source = desktop["source"]?.value as? [String: AnyCodable],
              let kind = source["kind"]?.value as? String,
              let sessionKey = record.sessionkey
        else { return nil }
        let sourceID: String
        switch kind {
        case "host" where source.keys.count == 1:
            sourceID = "gateway"
        case "node" where Set(source.keys) == ["kind", "nodeId"]:
            guard let nodeID = source["nodeId"]?.value as? String,
                  !nodeID.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            else { return nil }
            sourceID = "node:" + nodeID
        case "environment" where Set(source.keys) == ["kind", "environmentId"]:
            guard let environmentID = source["environmentId"]?.value as? String,
                  !environmentID.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            else { return nil }
            sourceID = environmentID
        default:
            return nil
        }
        self.requestID = record.id
        self.questionID = question.questionid
        self.sessionKey = sessionKey
        self.runID = record.runid
        self.sourceID = sourceID
    }
}

extension EnvironmentValues {
    @Entry public var openClawOpenQuestionDesktop: (@MainActor (OpenClawQuestionDesktopHandoff) -> Void)?
}

extension OpenClawQuestionCardModel {
    public var desktopHandoffs: [OpenClawQuestionDesktopHandoff] {
        guard !self.awaitsDesktopConfirmation else { return [] }
        let status = self.status()
        guard status == .pending || status == .submitting else { return [] }
        return self.record.questions.compactMap { OpenClawQuestionDesktopHandoff(record: self.record, question: $0) }
    }
}

extension OpenClawChatViewModel {
    public func suspendDesktopHandoffs() {
        self.questionRefreshGeneration &+= 1
        self.questionRefreshRetryTask?.cancel()
        self.questionRefreshRetryTask = nil
        for card in self.questionCards where !card.desktopHandoffs.isEmpty {
            card.awaitsDesktopConfirmation = true
        }
    }

    public var activeDesktopHandoffs: [OpenClawQuestionDesktopHandoff] {
        self.visibleQuestionCards.flatMap(\.desktopHandoffs)
    }

    public var pendingDesktopHandoffs: [OpenClawQuestionDesktopHandoff] {
        self.visibleQuestionCards.filter { $0.status() == .pending }.flatMap(\.desktopHandoffs)
    }
}
