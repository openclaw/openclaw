import CryptoKit
import Foundation

/// What a pinned claw's own Gateway key signed about the end of its v1 identity.
public enum OpenClawIDRetirement: Sendable, Equatable {
    /// The claw handed its address to a successor. Proves continuity of address, never access to it.
    case upgraded(successorClawID: String)
    case unlinked
}

public enum OpenClawIDRetirementError: LocalizedError, Sendable, Equatable {
    case retired(OpenClawIDRetirement)
    /// Discovery reported the claw gone without evidence this device can verify.
    case unverified
    /// The claw's address uses a protocol this app does not implement.
    case updateRequired

    public var errorDescription: String? {
        switch self {
        case .retired(.upgraded):
            "This claw upgraded its security. Sign in to reconnect this device."
        case .retired(.unlinked):
            "This claw was unlinked from OpenClaw ID."
        case .unverified:
            "This claw's status couldn't be verified. Nothing on this device was changed."
        case .updateRequired:
            "Update OpenClaw to reconnect to this claw."
        }
    }
}

extension OpenClawIDRetirement {
    /// Verifies Discovery's `unlinked` refusal against the Gateway key and binding this device pinned.
    static func verify(
        response: Data,
        hostname: String,
        discoveryOrigin: URL,
        previous: OpenClawIDNodeTrustState) throws -> Self
    {
        do {
            guard let gateway = previous.bindingGatewayKey,
                  case let .object(root) = try OpenClawIDCanonicalJSON.parse(response),
                  case let .object(refusal) = root["error"],
                  try refusal["code"]?.text() == "unlinked", let unlink = refusal["unlink"]
            else { throw OpenClawIDRetirementError.unverified }
            let body = try OpenClawIDNodeTrust.envelope(unlink, type: "ClawUnlink", signer: gateway)
                .fields(["claw_id", "binding_seq"])
            let sequence = try body["binding_seq"]!.number(minimum: 1)
            guard try body["claw_id"]!.text() == previous.clawID, sequence >= previous.bindingSequence else {
                throw OpenClawIDRetirementError.unverified
            }
            guard let succession = refusal["succession"] else { return .unlinked }
            return try .upgraded(successorClawID: self.successor(
                succession,
                gateway: gateway,
                clawID: previous.clawID,
                hostname: hostname,
                audience: self.audience(discoveryOrigin),
                bindingSequence: sequence))
        } catch {
            throw OpenClawIDRetirementError.unverified
        }
    }

    private static func successor(
        _ value: OpenClawIDCanonicalJSON,
        gateway: String,
        clawID: String,
        hostname: String,
        audience: String,
        bindingSequence: Int64) throws -> String
    {
        let record = try value.fields(["body", "signer", "signature"])
        let body = record["body"]!
        let fields = try body.fields([
            "audience", "hostname", "predecessorBindingSeq", "predecessorClawId",
            "successorBindingDigest", "successorClawId",
        ])
        let successor = try fields["successorClawId"]!.text()
        guard try record["signer"]!.text() == gateway,
              try fields["audience"]!.text() == audience,
              try fields["hostname"]!.text() == hostname,
              try fields["predecessorClawId"]!.text() == clawID,
              try fields["predecessorBindingSeq"]!.number(minimum: 1) == bindingSequence,
              OpenClawIDNodeEnrollmentLink.matches(successor, "^[0-9a-f]{32}$"), successor != clawID
        else { throw OpenClawIDRetirementError.unverified }
        _ = try OpenClawIDNodeIdentity.decodeBase64URL(fields["successorBindingDigest"]!.text(), count: 32)
        let signature = try OpenClawIDNodeIdentity.decodeBase64URL(record["signature"]!.text(), count: 64)
        let key = try Curve25519.Signing.PublicKey(
            rawRepresentation: OpenClawIDNodeIdentity.unhex(gateway, prefix: "ed25519:"))
        guard key.isValidSignature(
            signature, for: Data("openclaw/claw-succession/v2\0".utf8) + body.encoded)
        else { throw OpenClawIDRetirementError.unverified }
        return successor
    }

    private static func audience(_ origin: URL) -> String {
        let port = origin.port.map { ":\($0)" } ?? ""
        return "\(origin.scheme ?? "")://\(origin.host ?? "")\(port)"
    }
}

/// The protocol Discovery reports for a claw address. Unsigned, so it only chooses what to tell the
/// person; it never grants access or retires a pairing.
public enum OpenClawIDHostnameProtocol: Sendable, Equatable {
    case v1, v2
    case unsupported(String)
}

extension OpenClawIDDiscoveryAccount {
    /// Nil when Discovery does not know the address.
    public func hostnameProtocol(_ hostname: String) async throws -> OpenClawIDHostnameProtocol? {
        guard OpenClawIDNodeEnrollmentLink.validHostname(hostname) else {
            throw OpenClawIDNodeEnrollmentError.malformed
        }
        let data: Data
        do {
            data = try await self.call(
                "GET", "/v2/hostnames/\(hostname)/protocol", bearer: nil, expectedStatus: 200)
        } catch OpenClawIDNodeEnrollmentError.discoveryRejected(404) {
            return nil
        }
        guard case let .object(fields) = try OpenClawIDCanonicalJSON.parse(data),
              let value = try fields["protocol"]?.text(), !value.isEmpty, value.utf8.count <= 64
        else { throw OpenClawIDNodeEnrollmentError.malformed }
        return switch value {
        case "v1": .v1
        case "v2": .v2
        default: .unsupported(value)
        }
    }
}
