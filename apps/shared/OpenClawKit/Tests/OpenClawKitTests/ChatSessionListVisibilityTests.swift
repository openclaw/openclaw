import Foundation
import Testing
@testable import OpenClawChatUI

struct ChatSessionListVisibilityTests {
    @Test(arguments: ["classification", "createdSurface"])
    func `decoded publication rows follow the system display filter`(_ field: String) throws {
        let data = Data(#"""
        {"key":"agent:main:dashboard:publication","label":"Publish release",
         "createdActor":{"type":"human"},"\#(field)":"github-publication"}
        """#.utf8)
        let row = try JSONDecoder().decode(OpenClawChatSessionEntry.self, from: data)

        #expect(row.classification == (field == "classification" ? "github-publication" : nil))
        #expect(row.createdSurface == (field == "createdSurface" ? "github-publication" : nil))
        #expect(OpenClawChatSessionListVisibility.isSystemCreatedSessionRow(row))
        #expect(!ChatSessionSidebarModel.ViewOptions().includes(row))
        #expect(ChatSessionSidebarModel.ViewOptions(showSystem: true).includes(row))
    }

    @Test func `a publication label alone does not hide an ordinary conversation`() throws {
        let data = Data(#"""
        {"key":"agent:main:dashboard:publication","label":"GitHub publication",
         "createdActor":{"type":"human"}}
        """#.utf8)
        let row = try JSONDecoder().decode(OpenClawChatSessionEntry.self, from: data)

        #expect(!OpenClawChatSessionListVisibility.isSystemCreatedSessionRow(row))
        #expect(ChatSessionSidebarModel.ViewOptions().includes(row))
    }
}
