import Observation
import OpenClawChatUI
import OpenClawKit
import SwiftUI
import UIKit

/// Plugin artwork the Gateway serves, loaded once per screen and shared by the list and its detail pages.
@MainActor
@Observable
final class NativeToolArtworkStore {
    private(set) var images: [String: UIImage] = [:]
    @ObservationIgnored private var requested: Set<String> = []
    @ObservationIgnored private var loader: IOSSourceResourceLoader?
    @ObservationIgnored private var route: GatewayNodeSessionRoute?

    func connect(loader: IOSSourceResourceLoader, route: GatewayNodeSessionRoute?) {
        guard route != self.route else { return }
        self.reset()
        self.loader = loader
        self.route = route
    }

    func reset() {
        self.images = [:]
        self.requested = []
        self.loader = nil
        self.route = nil
    }

    func loadPluginIcon(_ pluginID: String) async {
        guard let loader, let route, !self.requested.contains(pluginID) else { return }
        self.requested.insert(pluginID)
        // A miss keeps the fallback until the list reloads; rows scrolling back don't ask again.
        guard let data = await loader.pluginIcon(pluginID: pluginID, route: route),
              route == self.route,
              let image = UIImage(data: data)
        else { return }
        self.images[pluginID] = image
    }
}

/// The square that identifies a plugin or skill: the plugin's own artwork when the Gateway has it,
/// otherwise its provider's mark from the model picker, otherwise a glyph for its kind. Skills use
/// the emoji their author picked.
struct NativeToolArtwork: View {
    enum Subject: Equatable {
        case plugin(id: String, category: String?)
        case skill(emoji: String?)
    }

    let subject: Subject
    var size: CGFloat = 32
    var store: NativeToolArtworkStore?

    private var shape: RoundedRectangle {
        RoundedRectangle(cornerRadius: self.size * 0.225, style: .continuous)
    }

    var body: some View {
        Group {
            if case let .plugin(id, _) = self.subject, let image = self.store?.images[id] {
                Image(uiImage: image)
                    .resizable()
                    .interpolation(.high)
                    .scaledToFill()
                    .transition(.opacity)
            } else {
                self.placeholder
            }
        }
        .frame(width: self.size, height: self.size)
        .clipShape(self.shape)
        .overlay {
            self.shape.strokeBorder(Color.primary.opacity(0.1), lineWidth: 0.5)
        }
        .animation(.easeOut(duration: 0.2), value: self.loadedImage)
        .task(id: self.pluginID) {
            guard let pluginID else { return }
            await self.store?.loadPluginIcon(pluginID)
        }
        .accessibilityHidden(true)
    }

    private var pluginID: String? {
        if case let .plugin(id, _) = self.subject { return id }
        return nil
    }

    private var loadedImage: Bool {
        self.pluginID.flatMap { self.store?.images[$0] } != nil
    }

    private var placeholder: some View {
        ZStack {
            Color(uiColor: .tertiarySystemFill)
            switch self.subject {
            case let .plugin(id, category):
                if let asset = ChatProviderMarks.assetName(for: id) {
                    Image(asset)
                        .renderingMode(.template)
                        .resizable()
                        .scaledToFit()
                        .foregroundStyle(Color.primary)
                        .padding(self.size * 0.22)
                } else {
                    self.glyph(Self.symbol(category: category))
                }
            case let .skill(emoji):
                if let emoji = emoji?.trimmedNonEmpty {
                    Text(verbatim: emoji)
                        .font(OpenClawType.avatar(size: self.size * 0.54))
                        .minimumScaleFactor(0.5)
                        .lineLimit(1)
                } else {
                    self.glyph("text.book.closed")
                }
            }
        }
    }

    private func glyph(_ name: String) -> some View {
        Image(systemName: name)
            .resizable()
            .scaledToFit()
            .fontWeight(.medium)
            .foregroundStyle(SettingsInk.secondary)
            .padding(self.size * 0.25)
    }

    static func symbol(category: String?) -> String {
        switch category {
        case "provider": "cpu"
        case "channel": "bubble.left.and.bubble.right"
        case "tool": "wrench.and.screwdriver"
        case "memory": "brain"
        default: "puzzlepiece.extension"
        }
    }
}
