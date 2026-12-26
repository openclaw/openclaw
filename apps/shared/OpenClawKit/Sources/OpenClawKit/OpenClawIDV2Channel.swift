import CryptoKit
import Foundation

@available(macOS 26, iOS 26, watchOS 26, tvOS 26, visionOS 26, *)
public struct OpenClawIDV2Channel: Sendable {
    let device: OpenClawIDV2Device
    let context: OpenClawIDClientRecoveryContext
    let route: OpenClawIDV2Route
    let grantID: String
    let scopeDigest: String
    let clientKey: String

    private static let nonceSize = 32
    private static let signatureSize = 4627

    func authenticate(_ connection: any OpenClawIDNodeConnection) async throws {
        try Task.checkCancellation()
        guard let bound = connection as? any OpenClawIDNodeChannelConnection else {
            throw OpenClawIDNodeTransportError.wrongRoute
        }
        var facts = try bound.channelBinding()
        defer { facts.exporter.resetBytes(in: 0..<facts.exporter.count) }
        guard facts.clientKey == self.clientKey, facts.serverKey == self.route.serverKey,
              facts.clientKey != facts.serverKey, facts.exporter.count == Self.nonceSize,
              OpenClawIDClientRecoveryContext.validField(self.grantID)
        else { throw OpenClawIDNodeTransportError.wrongRoute }
        _ = try OpenClawIDNodeIdentity.unhex(facts.clientKey, prefix: "iroh:")
        _ = try OpenClawIDNodeIdentity.decodeBase64URL(self.scopeDigest, count: 32)
        let gateway = try MLDSA87.PublicKey(rawRepresentation: OpenClawIDNodeIdentity.decodeBase64URL(
            self.route.gatewayKey, count: 2592))
        let stream = try await connection.openBi()
        let reader = OpenClawIDNodeFrameReader(stream: stream)
        let hello = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }
        try Task.checkCancellation()
        try await stream.write(OpenClawIDNodeTunnelCodec.frame(hello))
        let challengeSize = Self.nonceSize + Self.signatureSize
        guard let challenge = try await reader.next(limit: challengeSize), challenge.count == challengeSize else {
            throw OpenClawIDNodeTransportError.malformedFrame
        }
        let body = self.transcript(hello: hello, challenge: challenge.prefix(Self.nonceSize), exporter: facts.exporter)
        let message = Data("openclaw/gateway-channel/v2\0".utf8) + body
        guard gateway.isValidSignature(Data(challenge.dropFirst(Self.nonceSize)), for: message) else {
            throw OpenClawIDNodeTransportError.wrongRoute
        }
        try Task.checkCancellation()
        let proof = try self.device.sign(context: self.context, purpose: "channel", payload: body)
        guard proof.count == 64 + Self.signatureSize else { throw OpenClawIDNodeTransportError.malformedFrame }
        try Task.checkCancellation()
        try await stream.write(OpenClawIDNodeTunnelCodec.frame(proof))
        try await stream.finish()
        guard let receipt = try await reader.next(limit: Self.signatureSize), receipt.count == Self.signatureSize,
              try await stream.read(maxBytes: 1) == nil
        else { throw OpenClawIDNodeTransportError.malformedFrame }
        let accepted = Data("openclaw/channel-accepted/v2\0".utf8) + body + Data([0]) + Data(SHA256.hash(data: proof))
        guard gateway.isValidSignature(receipt, for: accepted) else { throw OpenClawIDNodeTransportError.wrongRoute }
        try Task.checkCancellation()
    }

    private func transcript(hello: Data, challenge: Data, exporter: Data) -> Data {
        OpenClawIDCanonicalJSON.object([
            "v": .integer(2),
            "alpn": .string(OpenClawIDNodeTunnelProtocol.channelALPN),
            "profile": .string("Ed25519+ML-DSA-87"),
            "clawId": .string(self.context.clawID),
            "generation": .string(self.context.generation),
            "bindingDigest": .string(self.route.bindingDigest),
            "routeDigest": .string(self.route.routeDigest),
            "revision": .integer(self.route.revision),
            "clientKey": .string(self.clientKey),
            "serverKey": .string(self.route.serverKey),
            "role": .string(self.context.role.rawValue),
            "grantId": .string(self.grantID),
            "scopeDigest": .string(self.scopeDigest),
            "keys": self.device.keys,
            "connection": .string(OpenClawIDNodeIdentity.base64URL(exporter)),
            "clientChallenge": .string(OpenClawIDNodeIdentity.base64URL(hello)),
            "gatewayChallenge": .string(OpenClawIDNodeIdentity.base64URL(challenge)),
        ]).encoded
    }
}
