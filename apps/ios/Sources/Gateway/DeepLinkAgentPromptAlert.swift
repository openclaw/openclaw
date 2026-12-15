import SwiftUI

struct DeepLinkAgentPromptAlert: ViewModifier {
    @Environment(NodeAppModel.self) private var appModel: NodeAppModel

    private var promptBinding: Binding<NodeAppModel.AgentDeepLinkPrompt?> {
        Binding(
            get: { self.appModel.pendingAgentDeepLinkPrompt },
            set: { _ in
                // Keep prompt state until explicit user action.
            })
    }

    func body(content: Content) -> some View {
        content.alert(item: self.promptBinding) { prompt in
            Alert(
                title: Text("Run OpenClaw agent?")
                    .font(OpenClawType.headline),
                message: Text(verbatim: prompt.request.sessionKey.map { sessionKey in
                    String(
                        format: String(localized: """
                        Message:
                        %1$@

                        Session:
                        %2$@

                        URL:
                        %3$@
                        """),
                        prompt.messagePreview,
                        sessionKey,
                        prompt.urlPreview)
                } ?? String(
                    format: String(localized: """
                    Message:
                    %1$@

                    URL:
                    %2$@
                    """),
                    prompt.messagePreview,
                    prompt.urlPreview))
                    .font(OpenClawType.subhead),
                primaryButton: .cancel(
                    Text("Cancel")
                        .font(OpenClawType.subheadSemiBold))
                {
                    self.appModel.declinePendingAgentDeepLinkPrompt(id: prompt.id)
                },
                secondaryButton: .default(
                    Text("Run")
                        .font(OpenClawType.subheadSemiBold))
                {
                    Task { await self.appModel.approvePendingAgentDeepLinkPrompt(id: prompt.id) }
                })
        }
    }
}

extension View {
    func deepLinkAgentPromptAlert() -> some View {
        self.modifier(DeepLinkAgentPromptAlert())
    }
}
