/// What the composer's single primary button does. The phone composer never shows Stop and Send
/// side by side: one button in one place changes its glyph and action with the state.
enum ChatComposerPrimaryRole: Equatable {
    /// What Talk can be for the button: absent, ready to start, or a live conversation.
    enum Talk: Equatable {
        case unavailable
        case available
        case live(canStop: Bool)
    }

    case talk
    case send
    case stop

    /// The one place that maps composer state to the primary button. Sending a message that asks
    /// for a reply goes straight from Send to Stop; the message itself shows that it is sending.
    static func resolve(
        hasDraftToSend: Bool,
        canSendDraft: Bool,
        // A stoppable reply, or one this client sent just now that has not registered yet.
        hasReplyToStop: Bool,
        hasReplyRunningElsewhere: Bool,
        hasBlockingRunActivity: Bool,
        isLocalVoiceCaptureActive: Bool,
        talk: Talk) -> Self?
    {
        // The call row owns End Talk. Only a stoppable reply needs the trailing slot during Talk.
        if case let .live(canStop) = talk {
            return canStop ? .stop : nil
        }
        if hasReplyToStop {
            // An eligible follow-up takes the slot. Clearing the draft restores Stop.
            // If the draft cannot go out during this reply, keep Stop available.
            return hasDraftToSend && canSendDraft ? .send : .stop
        }
        if talk == .available, OpenClawChatComposer.showsCompactTalkControl(
            hasDraftToSend: hasDraftToSend,
            hasBlockingRunActivity: hasBlockingRunActivity,
            isLocalVoiceCaptureActive: isLocalVoiceCaptureActive)
        {
            return .talk
        }
        // A reply this client cannot stop: Stop, inert, while the field is empty.
        // Local capture keeps its own stop.
        if hasReplyRunningElsewhere, !hasDraftToSend, !isLocalVoiceCaptureActive {
            return .stop
        }
        return .send
    }
}

/// What VoiceOver reads for the primary button. A hint only says something the button can do now,
/// or why it cannot; an empty string means none.
struct ChatComposerPrimaryAccessibility: Equatable {
    let label: String
    let value: String
    let hint: String

    static func talk(isActive: Bool, isConnected: Bool, liveStatus: String) -> Self {
        if isActive {
            return Self(label: String(localized: "End voice conversation"), value: liveStatus, hint: "")
        }
        return Self(
            label: String(localized: "Start voice conversation"),
            value: "",
            hint: isConnected ? "" : String(localized: "Voice conversations aren’t available while disconnected."))
    }

    /// `sendKeepsReply` is false only in the Gateway's interrupt mode, where sending stops the reply.
    static func send(isReplyRunning: Bool, sendKeepsReply: Bool) -> Self {
        Self(
            label: String(localized: "Send message"),
            value: "",
            hint: isReplyRunning && sendKeepsReply
                ? String(localized: "Sends without stopping the reply. Clear your message to show Stop response.")
                : "")
    }

    static func stop(canStop: Bool, isStopping: Bool) -> Self {
        let label = String(localized: "Stop response")
        if isStopping {
            return Self(label: label, value: String(localized: "Stopping"), hint: "")
        }
        return Self(
            label: label,
            value: "",
            hint: canStop ? "" : String(localized: "Can’t stop this reply from this device right now."))
    }
}
