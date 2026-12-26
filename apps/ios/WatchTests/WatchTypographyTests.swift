import SwiftUI
import Testing
import UIKit
@testable import OpenClawWatchApp

struct WatchTypographyTests {
    @MainActor
    @Test(arguments: [DynamicTypeSize.large, .xxLarge])
    func `40 mm chat composer keeps the Write title visible beside the voice button`(_ size: DynamicTypeSize) throws {
        var titleIsTruncated: Bool?
        let composer = WatchChatComposer(
            onComposeMessage: {},
            onStartVoiceTurn: {},
            isAwaitingVoiceReply: false,
            onCancelVoiceTurn: {},
            isSpeaking: false,
            onStopSpeaking: {})
            .overlayPreferenceValue(Text.LayoutKey.self) { labels in
                titleIsTruncated = labels.first?.layout.isTruncated
                return Color.clear
            }
            .environment(\.locale, Locale(identifier: "en"))
            .dynamicTypeSize(size)
            .frame(width: 136)

        _ = try #require(ImageRenderer(content: composer).cgImage)
        #expect(titleIsTruncated == false)
    }

    @Test func `chat headers identify new replies and keep system messages distinct`() {
        let user = WatchChatItem(id: "1", role: "user", text: "Hello")
        let reply = WatchChatItem(id: "2", role: "assistant", text: "Hello!")
        let followUp = WatchChatItem(id: "3", role: "Assistant", text: "How can I help?")
        let system = WatchChatItem(id: "4", role: "system", text: "Session started")

        #expect(!user.showsSender(after: reply, compact: false))
        #expect(reply.showsSender(after: nil, compact: false))
        #expect(reply.showsSender(after: user, compact: false))
        #expect(!followUp.showsSender(after: reply, compact: false))
        #expect(followUp.showsSender(after: system, compact: false))
        #expect(!reply.showsSender(after: user, compact: true))
        #expect(system.showsSender(after: reply, compact: true))
    }

    @Test func `bundled fonts load from watch app bundle`() {
        for name in [
            "RedHatDisplay-Regular",
            "Inter-Regular",
            "Inter-Italic",
            "JetBrainsMono-Regular",
            "JetBrainsMono-Medium",
            "JetBrainsMono-SemiBold",
        ] {
            #expect(UIFont(name: name, size: 12) != nil, "Missing bundled font: \(name)")
        }
    }

    @available(watchOS 26.0, *)
    @Test func `watch text fonts scale with Dynamic Type`() {
        let fonts: [(String, Font)] = [
            ("title", WatchClawType.title(size: 17)),
            ("body", WatchClawType.body(size: 15)),
            ("label", WatchClawType.label()),
            ("avatar", WatchClawType.avatar(size: 12)),
            ("captionSemiBold", WatchClawType.captionSemiBold),
            ("captionBold", WatchClawType.captionBold),
            ("caption2", WatchClawType.caption2),
            ("command", WatchClawType.command),
        ]
        for (name, font) in fonts {
            #expect(
                Self.pointSize(of: font, at: .accessibility5) > Self.pointSize(of: font, at: .large),
                "\(name) ignores Dynamic Type")
        }
    }

    @available(watchOS 26.0, *)
    private static func pointSize(of font: Font, at size: DynamicTypeSize) -> CGFloat {
        var environment = EnvironmentValues()
        environment.dynamicTypeSize = size
        return font.resolve(in: environment.fontResolutionContext).pointSize
    }
}
