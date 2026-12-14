#if os(iOS)
import ImageIO
import SwiftUI
import UniformTypeIdentifiers

struct ChatSubmittedAppContext: View {
    let items: [OpenClawChatMessage.OpenClawMetadata.AppContextItem]
    let alignment: HorizontalAlignment

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 6) { self.labels }
            VStack(alignment: self.alignment, spacing: 6) { self.labels }
        }
    }

    private var labels: some View {
        ForEach(self.items.indices, id: \.self) { index in
            let item = self.items[index]
            HStack(spacing: 6) {
                Group {
                    if let icon = item.icon, let image = Self.thumbnail(icon) {
                        Image(decorative: image, scale: 1)
                            .resizable()
                            .scaledToFit()
                    } else {
                        Image(systemName: "doc.text")
                            .font(.system(size: 14))
                            .foregroundStyle(.secondary)
                    }
                }
                .frame(width: 15, height: 15)
                .accessibilityHidden(true)
                Text(verbatim: item.title)
                    .font(OpenClawChatTypography.body(size: 15, weight: .medium, relativeTo: .subheadline))
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.leading, 10)
            .padding(.trailing, 12)
            .padding(.vertical, 7)
            .background(.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 12))
        }
    }

    static func thumbnail(_ icon: String) -> CGImage? {
        guard icon.hasPrefix("data:image/"), let bytes = OpenClawSidebarAgentAvatarSource.inlineData(icon),
              let source = CGImageSourceCreateWithData(bytes as CFData, nil),
              let type = CGImageSourceGetType(source) as String?,
              [
                  UTType.png.identifier,
                  UTType.jpeg.identifier,
                  UTType.gif.identifier,
                  UTType.webP.identifier,
                  "public.avif",
              ].contains(type)
        else { return nil }
        return ChatMediaImageDecoder.decode(source, maxPixelSize: 45)
    }
}
#endif
