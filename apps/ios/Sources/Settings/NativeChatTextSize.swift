import SwiftUI

enum NativeChatTextSize: String, CaseIterable, Identifiable {
    case smaller
    case standard
    case larger

    static let storageKey = "chat.textSize"
    var id: String {
        self.rawValue
    }

    var title: String {
        switch self {
        case .smaller: String(localized: "Smaller", comment: "Text size for native chat on this device")
        case .standard: String(localized: "Default", comment: "Text size for native chat on this device")
        case .larger: String(localized: "Larger", comment: "Text size for native chat on this device")
        }
    }

    func dynamicTypeSize(relativeTo systemSize: DynamicTypeSize) -> DynamicTypeSize {
        // The in-app density preference must not reduce a system accessibility size.
        guard !systemSize.isAccessibilitySize else { return systemSize }
        let sizes: [DynamicTypeSize] = [.xSmall, .small, .medium, .large, .xLarge, .xxLarge, .xxxLarge]
        guard let index = sizes.firstIndex(of: systemSize) else { return systemSize }
        let offset = self == .smaller ? -1 : self == .larger ? 1 : 0
        return sizes[min(max(index + offset, 0), sizes.count - 1)]
    }
}

struct NativeChatTextSizing: ViewModifier {
    @Environment(AppAppearanceModel.self) private var appearanceModel
    @Environment(\.dynamicTypeSize) private var systemSize

    func body(content: Content) -> some View {
        content.environment(
            \.dynamicTypeSize,
            self.appearanceModel.chatTextSize.dynamicTypeSize(relativeTo: self.systemSize))
    }
}
