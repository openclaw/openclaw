import Foundation
import SwiftUI

public struct OpenClawApprovalExplanation: Codable, Equatable, Sendable {
    public let agentPurpose: String?
    public let origin: String
    public let actionClass: String
    public let denyConsequence: String

    public init(projection: some Encodable) throws {
        self = try JSONDecoder().decode(Self.self, from: JSONEncoder().encode(projection))
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: Key.self)
        let allowed = Set(["agentPurpose", "origin", "actionClass", "denyConsequence"])
        guard container.allKeys.allSatisfy({ allowed.contains($0.stringValue) }) else {
            throw DecodingError.dataCorrupted(.init(
                codingPath: decoder.codingPath, debugDescription: "Unknown approval explanation field"))
        }
        self.agentPurpose = container.contains(Key("agentPurpose"))
            ? try container.decode(String.self, forKey: Key("agentPurpose")) : nil
        self.origin = try container.decode(String.self, forKey: Key("origin"))
        self.actionClass = try container.decode(String.self, forKey: Key("actionClass"))
        self.denyConsequence = try container.decode(String.self, forKey: Key("denyConsequence"))
        guard self.agentPurpose.map({ (1...240).contains($0.unicodeScalars.count) }) ?? true,
              (1...240).contains(self.origin.unicodeScalars.count),
              (1...256).contains(self.denyConsequence.unicodeScalars.count),
              ["read", "write", "run", "spawn", "unknown"].contains(self.actionClass)
        else {
            throw DecodingError.dataCorrupted(.init(
                codingPath: decoder.codingPath, debugDescription: "Invalid approval explanation"))
        }
    }

    public enum ValidationError: Error {
        case invalidExplanation
    }

    public static func decodeResult<Result: Decodable>(_ type: Result.Type, from data: Data) throws -> Result {
        try JSONDecoder().decode(ValidatedResult<Result>.self, from: data).value
    }

    private struct ValidatedResult<Result: Decodable>: Decodable {
        let value: Result

        init(from decoder: Decoder) throws {
            let root = try decoder.container(keyedBy: Key.self)
            let approval = try root.nestedContainer(keyedBy: Key.self, forKey: Key("approval"))
            let presentation = try approval.nestedContainer(keyedBy: Key.self, forKey: Key("presentation"))
            if presentation.contains(Key("explanation")) {
                do {
                    _ = try presentation.decode(OpenClawApprovalExplanation.self, forKey: Key("explanation"))
                } catch {
                    throw ValidationError.invalidExplanation
                }
            }
            self.value = try Result(from: decoder)
        }
    }

    public static func displayText(_ text: String) -> String {
        text.unicodeScalars.map { scalar in
            switch scalar.properties.generalCategory {
            case .control, .format, .lineSeparator, .paragraphSeparator:
                "\\u{\(String(scalar.value, radix: 16, uppercase: true))}"
            default:
                String(scalar)
            }
        }.joined()
    }

    private struct Key: CodingKey {
        let stringValue: String
        let intValue: Int? = nil

        init(_ value: String) {
            self.stringValue = value
        }

        init?(stringValue: String) {
            self.init(stringValue)
        }

        init?(intValue: Int) {
            nil
        }
    }
}

public struct OpenClawApprovalExplanationView: View {
    private let explanation: OpenClawApprovalExplanation
    private let isPending: Bool

    public init(explanation: OpenClawApprovalExplanation, isPending: Bool) {
        self.explanation = explanation
        self.isPending = isPending
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let purpose = self.explanation.agentPurpose {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Agent says (not verified)").font(OpenClawChatTypography.caption)
                    Text(verbatim: OpenClawApprovalExplanation.displayText(purpose))
                        .font(OpenClawChatTypography.caption)
                }
                .foregroundStyle(.secondary)
            }
            self.line(String(localized: "Origin"), self.explanation.origin)
            self.line(String(localized: "Action"), self.explanation.actionClass)
            if self.isPending {
                self.line(String(localized: "If you deny"), self.explanation.denyConsequence)
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .textSelection(.enabled)
    }

    private func line(_ label: String, _ value: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Text(verbatim: label).font(OpenClawChatTypography.caption).foregroundStyle(.secondary)
            Text(verbatim: OpenClawApprovalExplanation.displayText(value)).font(OpenClawChatTypography.caption)
        }
    }
}
