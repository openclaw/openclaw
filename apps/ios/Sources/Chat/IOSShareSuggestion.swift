import CryptoKit
import Foundation
import Intents
import OpenClawKit
import OSLog

/// Siri stores an opaque conversation ID, never an endpoint, session key, or message body.
struct IOSShareSuggestion {
    let contact: ShareAgentContact
    let group: String

    init?(_ config: ShareGatewayRelayConfig?) {
        guard let config, config.requiresForegroundSignIn != true, let contact = config.contact,
              let gateway = config.gatewayStableID, !gateway.isEmpty else { return nil }
        self.contact = contact
        self.group = Self.group(for: gateway)
    }

    static func group(for gateway: String) -> String {
        "openclaw.share." + Data(SHA256.hash(data: Data(gateway.utf8))).base64EncodedString()
    }

    var identifier: String {
        self.group + "." + Data(SHA256.hash(data: Data(self.contact.sessionKey.utf8))).base64EncodedString()
    }

    init?(intent: INIntent, config: ShareGatewayRelayConfig?) {
        guard let intent = intent as? INSendMessageIntent else { return nil }
        self.init(config)
        guard self.identifier == intent.conversationIdentifier else { return nil }
    }

    func interaction() -> INInteraction {
        let handle = INPersonHandle(value: self.identifier, type: .unknown)
        let recipient = INPerson(
            personHandle: handle,
            nameComponents: nil,
            displayName: self.contact.name,
            image: self.contact.avatar.map { INImage(imageData: $0) },
            contactIdentifier: nil,
            customIdentifier: self.identifier)
        let intent = INSendMessageIntent(
            recipients: [recipient],
            outgoingMessageType: .outgoingMessageText,
            content: nil,
            speakableGroupName: nil,
            conversationIdentifier: self.identifier,
            serviceName: nil,
            sender: nil,
            attachments: nil)
        let interaction = INInteraction(intent: intent, response: nil)
        interaction.direction = .outgoing
        interaction.groupIdentifier = self.group
        return interaction
    }

    func donate() {
        self.interaction().donate { @Sendable error in
            if let error = error as NSError? {
                Self.logger.notice("Share suggestion donation failed: \(error.domain, privacy: .public) \(error.code)")
            }
        }
    }

    static func forget(gateway: String) {
        INInteraction.delete(with: self.group(for: gateway)) { @Sendable error in
            if error != nil { Self.logger.notice("Share suggestion removal failed") }
        }
    }

    private static let logger = Logger(subsystem: "ai.openclawfoundation.app", category: "ShareSuggestions")
}
