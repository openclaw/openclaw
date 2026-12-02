import Foundation
import Testing
@testable import OpenClawChatUI

/// The Control UI and Android run the same cases, so every platform shortens the same names.
struct ChatModelCompactNameTests {
    private struct Item: Decodable {
        let name: String
        let modelId: String
        let maker: String?
    }

    private struct NameCase: Decodable {
        let name: String
        let modelId: String
        let maker: String?
        let expected: String
    }

    private struct SetCase: Decodable {
        let about: String
        let items: [Item]
        let expected: [String]
    }

    private struct Cases: Decodable {
        let names: [NameCase]
        let sets: [SetCase]
    }

    private static func cases() throws -> Cases {
        let url = try #require(Bundle.module.url(
            forResource: "model-compact-names",
            withExtension: "json",
            subdirectory: "Fixtures"))
        return try JSONDecoder().decode(Cases.self, from: Data(contentsOf: url))
    }

    @Test func `each name compacts as the shared cases say`() throws {
        for item in try Self.cases().names {
            #expect(
                ChatModelCompactName.name(item.name, modelID: item.modelId, maker: item.maker) == item.expected,
                "\(item.name) beside \(item.maker ?? "no mark")")
        }
    }

    @Test func `choices shown together stay apart as the shared cases say`() throws {
        for set in try Self.cases().sets {
            let names = ChatModelCompactName.names(set.items.map {
                (name: $0.name, modelID: $0.modelId, maker: $0.maker)
            })
            #expect(names == set.expected, "\(set.about)")
        }
    }
}
