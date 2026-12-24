import Foundation
import Testing
@testable import OpenClawChatUI

/// The Control UI runs the same cases, so both platforms shorten the same names.
struct ChatModelCompactNameTests {
    private struct NameCase: Decodable {
        let name: String
        let modelId: String
        let maker: String?
        let expected: String
    }

    private struct Cases: Decodable {
        let names: [NameCase]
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

}
