#if os(iOS)
import OpenClawKit
import SafariServices
import SwiftUI
import UIKit

struct ChatMCPConnectCards: View {
    let actions: [ChatMCPConnectAction]
    let transport: any OpenClawChatTransport

    @State private var logos: [String: UIImage] = [:]
    @State private var signingIn: ChatMCPConnectAction?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(self.actions) { action in
                ChatMCPConnectCard(action: action, logo: self.logos[action.serverName]) {
                    self.signingIn = action
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .task(id: self.actions.map(\.serverName)) {
            await self.loadLogos()
        }
        .sheet(item: self.$signingIn) { action in
            ChatMCPSignInBrowser(url: action.authorizationURL) {
                self.signingIn = nil
            }
            .ignoresSafeArea()
        }
    }

    private func loadLogos() async {
        let missing = self.actions.map(\.serverName).filter { self.logos[$0] == nil }
        guard !missing.isEmpty else { return }
        let loaded = await self.transport.loadMCPPluginIcons(serverNames: missing)
        guard !Task.isCancelled else { return }
        let images = loaded.compactMapValues { UIImage(data: $0) }
        guard !images.isEmpty else { return }
        withAnimation(.easeOut(duration: 0.2)) {
            self.logos.merge(images) { _, new in new }
        }
    }
}

private struct ChatMCPConnectCard: View {
    let action: ChatMCPConnectAction
    let logo: UIImage?
    let signIn: () -> Void

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        Group {
            if self.dynamicTypeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: 12) {
                    self.identity
                    self.button
                }
            } else {
                HStack(spacing: 12) {
                    self.identity
                    self.button
                }
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .openClawDecisionSurface()
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat-mcp-connect-\(self.action.serverName)")
    }

    private var identity: some View {
        HStack(spacing: 12) {
            ChatMCPPluginLogo(image: self.logo)
            VStack(alignment: .leading, spacing: 0) {
                Text(verbatim: self.action.serverName)
                    .font(OpenClawChatTypography.display(size: 17, weight: .semibold, relativeTo: .headline))
                    .foregroundStyle(Color(uiColor: OpenClawIOSBrand.strongText))
                    .lineLimit(1)
                    .truncationMode(.tail)
                Text(verbatim: self.action.domain)
                    .font(OpenClawChatTypography.body(size: 15, weight: .regular, relativeTo: .subheadline))
                    .foregroundStyle(Color(uiColor: OpenClawIOSBrand.tertiaryText))
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .accessibilityElement(children: .combine)
    }

    private var button: some View {
        Button(action: self.signIn) {
            Text("Sign in")
        }
        .buttonStyle(OpenClawDecisionButtonStyle.prominent)
        .fixedSize()
        .accessibilityLabel(Text(String(format: String(localized: "Sign in to %@"), self.action.serverName)))
        .accessibilityIdentifier("chat-mcp-connect-sign-in")
    }
}

private struct ChatMCPPluginLogo: View {
    let image: UIImage?

    @ScaledMetric(relativeTo: .headline) private var size: CGFloat = 40

    private var shape: RoundedRectangle {
        RoundedRectangle(cornerRadius: OpenClawDecisionCardMetrics.wellRadius, style: .continuous)
    }

    var body: some View {
        ZStack {
            if let image {
                Image(uiImage: image)
                    .resizable()
                    .interpolation(.high)
                    .scaledToFill()
                    .transition(.opacity)
            } else {
                Color(uiColor: OpenClawIOSBrand.mutedSurface)
                Image(systemName: "puzzlepiece.extension")
                    .resizable()
                    .scaledToFit()
                    .fontWeight(.medium)
                    .foregroundStyle(Color(uiColor: OpenClawIOSBrand.tertiaryText))
                    .padding(self.size * 0.27)
            }
        }
        .frame(width: self.size, height: self.size)
        .clipShape(self.shape)
        .overlay {
            self.shape.strokeBorder(Color.primary.opacity(0.1), lineWidth: 0.5)
        }
        .accessibilityHidden(true)
    }
}

private struct ChatMCPSignInBrowser: UIViewControllerRepresentable {
    let url: URL
    let onFinish: () -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onFinish: self.onFinish)
    }

    func makeUIViewController(context: Context) -> SFSafariViewController {
        let browser = SFSafariViewController(url: self.url)
        browser.delegate = context.coordinator
        return browser
    }

    func updateUIViewController(_: SFSafariViewController, context: Context) {
        context.coordinator.onFinish = self.onFinish
    }

    @MainActor
    final class Coordinator: NSObject, @MainActor SFSafariViewControllerDelegate {
        var onFinish: () -> Void

        init(onFinish: @escaping () -> Void) {
            self.onFinish = onFinish
        }

        func safariViewControllerDidFinish(_: SFSafariViewController) {
            self.onFinish()
        }
    }
}
#endif
