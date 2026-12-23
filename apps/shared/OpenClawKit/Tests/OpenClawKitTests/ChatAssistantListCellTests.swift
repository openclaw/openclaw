import Foundation
import Testing
@testable import OpenClawChatUI

struct ChatAssistantListCellTests {
    @Test func `trimming input changes grouping without replacing surviving cells`() throws {
        let user = testChatText(role: "user", text: "Request", at: 1, runID: "run")
        let answer = testChatText(role: "assistant", text: "Answer", at: 2, runID: "run", phase: "final_answer")
        func cells(_ messages: [OpenClawChatMessage]) -> [ChatAssistantListCell] {
            ChatAssistantListCell.cells(ChatAssistantRunGroup.build(
                ChatTranscriptRow.build(from: messages),
                liveRunID: nil,
                hasLiveContent: false,
                searchActive: false)[...])
        }
        let before = try #require(cells([user, answer]).last)
        let after = try #require(cells([answer]).first)
        #expect(before.group.id != after.group.id)
        #expect(before.id == after.id)
        #expect(after.id == .row(answer.id))
    }

    @Test func `work and answer keep separate cells but join their chrome`() {
        let work = testChatText(role: "assistant", text: "Working", at: 1, runID: "run", phase: "commentary")
        let answer = testChatText(role: "assistant", text: "Answer", at: 2, runID: "run", phase: "final_answer")
        let group = ChatAssistantRunGroup(
            id: .run("run", UUID(), 0),
            runID: "run",
            parts: [.row(.message(work)), .row(.message(answer))])
        let cells = ChatAssistantListCell.cells([group][...])
        #expect(cells.count == 2)
        #expect(cells[0].id != cells[1].id)
        #expect(!cells[0].joinsAbove && cells[0].joinsBelow)
        #expect(cells[1].joinsAbove && !cells[1].joinsBelow)
    }
}
