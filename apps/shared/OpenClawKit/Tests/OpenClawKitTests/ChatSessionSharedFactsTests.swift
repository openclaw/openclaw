import Foundation
import OpenClawChatUI
import OpenClawKit
import Testing

struct ChatSessionSharedFactsTests {
    @Test func `residual objects retain reference order and inline nulls`() throws {
        let compact = Data(#"""
        {"sharedFacts":[
          {"icon":"calendar","owner":{"actor":{"type":"human","id":"person"}}},
          {"icon":null,"owner":null}],
         "sessions":[{"key":"one","sharedFacts":[0]},
          {"key":"two","sharedFacts":[0,1]},
          {"key":"three","sharedFacts":[0],"owner":null}]}
        """#.utf8)
        let full = Data(#"""
        {"sessions":[{"key":"one","icon":"calendar","owner":{"actor":{"type":"human","id":"person"}}},
          {"key":"two","icon":null,"owner":null},
          {"key":"three","icon":"calendar","owner":null}]}
        """#.utf8)
        let decoder = JSONDecoder()
        #expect(try decoder.decode(OpenClawChatSessionsListResponse.self, from: compact).sessions ==
            decoder.decode(OpenClawChatSessionsListResponse.self, from: full).sessions)
        #expect(throws: DecodingError.self) {
            try decoder.decode(OpenClawChatSessionsListResponse.self, from: Data(#"""
            {"sharedFacts":[{"pinned":true}],"sessions":[{"key":"bad","sharedFacts":[1]}]}
            """#.utf8))
        }
    }

    @Test func `shared facts preserve full rows null overrides and page local indexes`() async throws {
        let compact = Data(#"""
        {"count":3,"totalCount":4,"offset":0,"nextOffset":3,"hasMore":true,
         "sharedFacts":[
          {"pinned":true,"pinnedAt":100,"archived":false,"unread":true,"hasActiveRun":true,
           "hasActiveSubagentRun":false,"snoozedUntil":20,"label":"First","autoLabel":"Automatic",
           "displayName":"Display","agentId":"main","category":"Work","parentSessionKey":"parent",
           "childSessions":["child"],"activeRunIds":["run"],"visibility":"shared","sharingRole":"owner",
           "origin":{"provider":"fixture","nullable":null},"deliveryContext":{"channel":"fixture"},
           "model":"fixture-model","totalTokens":42,"reasoningLevel":"high"},
          {"label":"Last","pinnedAt":0,"unread":false,"childSessions":[],"activeRunIds":[],
           "hasActiveRun":false,"origin":{"provider":"last"},"reasoningLevel":null}],
         "sessions":[
          {"key":"one","kind":"direct","updatedAt":null,"sharedFacts":[0,1]},
          {"key":"two","sharedFacts":[0],"pinned":null,"label":null,"snoozedUntil":null,
           "origin":null,"deliveryContext":{"channel":null},"totalTokens":0},
          {"key":"three"}]}
        """#.utf8)
        let full = Data(#"""
        {"sessions":[
          {"key":"one","kind":"direct","updatedAt":null,"pinned":true,"pinnedAt":0,"archived":false,
           "unread":false,"hasActiveRun":false,"hasActiveSubagentRun":false,"snoozedUntil":20,
           "label":"Last","autoLabel":"Automatic","displayName":"Display","agentId":"main",
           "category":"Work","parentSessionKey":"parent","childSessions":[],"activeRunIds":[],
           "visibility":"shared","sharingRole":"owner","origin":{"provider":"last"},
           "deliveryContext":{"channel":"fixture"},"model":"fixture-model","totalTokens":42,"reasoningLevel":null},
          {"key":"two","pinned":null,"pinnedAt":100,"archived":false,"unread":true,"hasActiveRun":true,
           "hasActiveSubagentRun":false,"snoozedUntil":null,"label":null,"autoLabel":"Automatic",
           "displayName":"Display","agentId":"main","category":"Work","parentSessionKey":"parent",
           "childSessions":["child"],"activeRunIds":["run"],"visibility":"shared","sharingRole":"owner",
           "origin":null,"deliveryContext":{"channel":null},"model":"fixture-model","totalTokens":0,
           "reasoningLevel":"high"},
          {"key":"three"}]}
        """#.utf8)
        let page = try await GatewayPayloadDecoding.decode(OpenClawChatSessionsListResponse.self, from: compact)
        let expected = try await GatewayPayloadDecoding.decode(OpenClawChatSessionsListResponse.self, from: full)
        #expect(page.sessions == expected.sessions)
        #expect(page.count == 3 && page.totalCount == 4 && page.offset == 0)
        #expect(page.nextOffset == 3 && page.nextOffsetPresent && page.hasMore == true)
        let next = try await GatewayPayloadDecoding.decode(OpenClawChatSessionsListResponse.self, from: Data(#"""
        {"offset":3,"nextOffset":null,"hasMore":false,"sharedFacts":[{"label":"Next page","pinned":false}],
         "sessions":[{"key":"four","sharedFacts":[0]}]}
        """#.utf8))
        #expect(next.sessions == [.init(key: "four", label: "Next page", pinned: false)])
        #expect(next.nextOffset == nil && next.nextOffsetPresent && next.hasMore == false)
        let restored = try JSONDecoder().decode(
            OpenClawChatSessionsListResponse.self, from: JSONEncoder().encode(page))
        #expect(restored.sessions == expected.sessions)
    }
}
