import Foundation
import Testing
@testable import OpenClaw

struct RuntimeLocalizationSourceGuardTests {
    @Test func `live activity state round trips every phase`() throws {
        for phase in OpenClawActivityAttributes.ContentState.Phase.allCases {
            let state = OpenClawActivityAttributes.ContentState(
                phase: phase,
                caption: "Fix login redirect",
                line: "Backend supplied detail",
                command: phase == .approval ? "pnpm build" : nil,
                approvalID: phase == .approval ? "approval-1" : nil,
                allowedDecisions: phase == .approval ? ["allow-once", "deny"] : nil,
                updatedAt: Date(timeIntervalSince1970: 1234),
                inCall: phase == .speaking,
                voiceSamples: phase == .speaking ? [12, 96, 240] : nil,
                stepID: 3)
            let data = try JSONEncoder().encode(state)
            let decoded = try JSONDecoder().decode(OpenClawActivityAttributes.ContentState.self, from: data)

            #expect(decoded == state)
        }
    }

    @Test func `live activity state decodes the shipped payloads as out of date or their nearest phase`() throws {
        let cases: [(String, OpenClawActivityAttributes.ContentState.Phase)] = [
            (#"{"status":"toolRunning","startedAt":1234,"agentBadge":"M"}"#, .working),
            (#"{"status":"voiceSpeaking","startedAt":1234}"#, .speaking),
            (#"{"status":"voiceListening","startedAt":1234}"#, .listening),
            (#"{"status":"approvalNeeded","startedAt":1234}"#, .offline),
            (#"{"statusText":"Idle","isIdle":true,"startedAt":1234}"#, .offline),
        ]

        for (json, expected) in cases {
            let decoded = try JSONDecoder().decode(
                OpenClawActivityAttributes.ContentState.self,
                from: Data(json.utf8))

            #expect(decoded.phase == expected)
            #expect(decoded.updatedAt == Date(timeIntervalSinceReferenceDate: 1234))
        }
    }

    @Test func `runtime owned copy remains localizable at render time`() throws {
        let widget = try Self.source("Sources/LiveActivity/OpenClawActivityViews.swift")
        let project = try Self.source("project.yml")
        let watchInbox = try Self.source("WatchApp/Sources/WatchInboxView.swift")
        let chat = try Self.sharedSource("OpenClawChatUI/ChatMessageViews.swift")

        #expect(widget.contains("Text(verbatim: line.text)"))
        #expect(project.contains("""
          OpenClawActivityWidget:
        """))
        #expect(project.contains("""
              - path: Resources/Localizable.xcstrings
                buildPhase: resources
        """))
        #expect(chat.contains("title: LocalizedStringResource"))
        #expect(chat.contains("accessibilityText: LocalizedStringResource"))
        #expect(chat.contains("Text(presentation.title)"))
        #expect(chat.contains("Text(presentation.accessibilityText)"))
        #expect(watchInbox.contains("case localized(LocalizedStringResource)"))
        #expect(!watchInbox.contains("WatchTextValue: ExpressibleByStringLiteral"))
        #expect(watchInbox.contains("accessory: .verbatim(self.store.talkSummaryText)"))
    }

    private static func source(_ path: String) throws -> String {
        try String(
            contentsOf: self.iosRoot.appendingPathComponent(path),
            encoding: .utf8)
    }

    private static func sharedSource(_ path: String) throws -> String {
        try String(
            contentsOf: self.iosRoot
                .deletingLastPathComponent()
                .appendingPathComponent("shared/OpenClawKit/Sources")
                .appendingPathComponent(path),
            encoding: .utf8)
    }

    private static let iosRoot = URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent()
        .deletingLastPathComponent()
}
