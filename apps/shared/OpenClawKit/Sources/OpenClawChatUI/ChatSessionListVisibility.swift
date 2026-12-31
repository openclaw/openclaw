import Foundation

/// Display classification shared by native session browsing and sidebar options.
public enum OpenClawChatSessionListVisibility {
    static func isCronSessionDisplayKey(_ key: String) -> Bool {
        let key = key.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return key.range(of: #"^(?:cron:|agent::*[^:]+:+cron:+[^:])"#, options: .regularExpression) != nil
    }

    static func isSystemCreatedSessionRow(_ session: OpenClawChatSessionEntry) -> Bool {
        if session.classification == "github-publication" || session.createdSurface == "github-publication" {
            return true
        }
        // Active Memory recall helpers use a reserved key, with or without a parent session.
        if session.key.trimmingCharacters(in: .whitespacesAndNewlines).range(
            of: #"^agent:[^:]+:(?:.+:)?active-memory:[a-f0-9]{12}$"#,
            options: [.regularExpression, .caseInsensitive]) != nil
        {
            return true
        }
        let named = [session.label, session.displayName, session.subject]
            .contains { ChatPayloadDecoding.trimmedNonEmptyString($0) != nil }
        // A named heartbeat remains conversational even with system provenance.
        if session.classification == "heartbeat" { return !named }
        if session.createdActor?.type == "system" { return true }
        let internalSource = session.createdVia == "run" || session.createdVia == "internal"
        return internalSource && session.createdActor?.type != "human" && !named
    }

    public static func isAutomationSession(_ session: OpenClawChatSessionEntry) -> Bool {
        self.isCronSessionDisplayKey(session.key) || self.isSystemCreatedSessionRow(session)
    }
}
