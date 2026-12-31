import Foundation
import OpenClawKit
import Testing
@testable import OpenClawChatUI

private struct ChatWorkedScenario: Decodable, CustomTestStringConvertible {
    struct Outcome: Decodable {
        let worked: [String]
        let inline: [String]
        var disclosures: Int?
        var order: [String]?
    }

    let name: String
    let messages: [OpenClawChatMessage]
    let worked: [String]
    let inline: [String]
    /// Where the Apple surface differs on purpose, such as a sign-in card drawn on the reply.
    let swift: Outcome?
    /// Nested activity and permission cards exist only in the iOS transcript.
    let iosOnly: Bool?
    let disclosures: Int?

    var testDescription: String {
        self.name
    }

    /// The web transcript runs the same file (chat-worked-fold-scenarios.test.ts).
    static func load() -> [Self] {
        struct File: Decodable {
            let scenarios: [ChatWorkedScenario]
        }
        var directory = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        while directory.path != "/" {
            let candidate = directory.appendingPathComponent("test/fixtures/chat-worked-fold-scenarios.json")
            if let data = try? Data(contentsOf: candidate) {
                return (try? JSONDecoder().decode(File.self, from: data).scenarios) ?? []
            }
            directory.deleteLastPathComponent()
        }
        return []
    }

    static var forThisPlatform: [Self] {
        #if os(iOS)
        self.load()
        #else
        self.load().filter { $0.iosOnly != true }
        #endif
    }
}

struct ChatWorkedScenarioTests {
    @Test func `scenario file loads`() {
        #expect(ChatWorkedScenario.load().count >= 28)
    }

    @Test(arguments: ChatWorkedScenario.forThisPlatform)
    fileprivate func `fold matches the shared outcome`(scenario: ChatWorkedScenario) throws {
        let rows = ChatTranscriptRow.collapseCompletedWork(
            ChatTranscriptRow.build(from: ChatTranscriptRow.mergeToolResults(in: scenario.messages)),
            runWorking: false)
        var folded: [OpenClawChatMessage] = []
        var visible: [OpenClawChatMessage] = []
        var disclosures = 0
        var presented: [OpenClawChatMessage] = []
        for row in rows {
            switch row {
            case let .message(message):
                visible.append(message)
                presented.append(message)
            // An activity run is a plain tool log, not the Worked disclosure.
            case let .completedWork(work) where work.isActivityRun:
                visible += work.messages
                presented += work.messages
            case let .completedWork(work):
                disclosures += 1
                folded += work.messages
                presented += work.messages
            default: break
            }
        }
        let worked = String(decoding: try JSONEncoder().encode(folded), as: UTF8.self)
        let inline = String(decoding: try JSONEncoder().encode(visible), as: UTF8.self)
        let expected = scenario.swift ??
            ChatWorkedScenario.Outcome(worked: scenario.worked, inline: scenario.inline)
        if let count = expected.disclosures ?? scenario.disclosures {
            #expect(disclosures == count)
        }
        for token in expected.worked {
            #expect(worked.contains("\"\(token)\""), "\(token) should be inside Worked")
            #expect(!inline.contains("\"\(token)\""), "\(token) should not also be inline")
        }
        for token in expected.inline {
            #expect(inline.contains("\"\(token)\""), "\(token) should be inline")
            #expect(!worked.contains("\"\(token)\""), "\(token) should be outside Worked")
        }
        if let order = expected.order {
            let transcript = String(decoding: try JSONEncoder().encode(presented), as: UTF8.self)
            let positions = order.compactMap { transcript.range(of: "\"\($0)\"")?.lowerBound }
            #expect(positions.count == order.count, "\(order) should all be shown")
            #expect(positions == positions.sorted(), "\(order) should keep their order")
        }
    }
}
