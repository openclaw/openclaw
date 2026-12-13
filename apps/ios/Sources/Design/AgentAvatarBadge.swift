import OpenClawChatUI
import OpenClawProtocol
import SwiftUI

/// An agent's portrait, or its emoji or initials once the app knows it has none.
struct AgentAvatarBadge: View {
    @Environment(NodeAppModel.self) private var appModel
    let agent: AgentSummary
    let size: CGFloat

    var body: some View {
        ZStack {
            if let image = self.appModel.agentAvatarImage(for: self.agent.id) {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFill()
            } else {
                Circle()
                    .fill(OpenClawSidebarPalette.elevated)
                    .overlay(Circle().strokeBorder(OpenClawSidebarPalette.hairline, lineWidth: 1))
                // Initials only once the portrait is known to be missing, so they never flash before it.
                if self.appModel.knowsAgentAvatar(for: self.agent.id) {
                    Text(verbatim: AgentIdentityPresentation.badge(
                        avatarText: self.agent.identity?["emoji"]?.value as? String,
                        displayName: AgentIdentityPresentation.displayName(for: self.agent)))
                        .font(OpenClawType.caption2Bold)
                        .foregroundStyle(OpenClawSidebarPalette.textStrong)
                        .minimumScaleFactor(0.65)
                        .lineLimit(1)
                }
            }
        }
        .frame(width: self.size, height: self.size)
        .clipShape(Circle())
        .accessibilityHidden(true)
    }
}

/// One agent row of a native agent menu: its name with its avatar. Menus draw only images, so the
/// avatar is rendered to one. The caller sets the name's font.
struct AgentMenuLabel: View {
    @Environment(NodeAppModel.self) private var appModel
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.displayScale) private var displayScale
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let agent: AgentSummary

    var body: some View {
        Label {
            Text(verbatim: AgentIdentityPresentation.displayName(for: self.agent))
        } icon: {
            self.avatarImage.renderingMode(.original)
        }
    }

    private var avatarImage: Image {
        let renderer = ImageRenderer(content: AgentAvatarBadge(agent: self.agent, size: 24)
            .environment(self.appModel)
            .environment(\.colorScheme, self.colorScheme)
            .environment(\.dynamicTypeSize, self.dynamicTypeSize))
        renderer.scale = self.displayScale
        guard let image = renderer.uiImage else {
            return Image(systemName: "person.crop.circle")
        }
        return Image(uiImage: image)
    }
}
