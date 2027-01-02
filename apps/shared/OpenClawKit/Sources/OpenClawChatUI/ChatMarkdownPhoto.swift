#if os(iOS)
import SwiftUI

struct ChatMarkdownPhoto: View {
    let item: ChatMarkdownPreprocessor.InlineImage

    var body: some View {
        if let image = self.item.image, let data = self.item.original, let mime = self.item.mimeType {
            let id = "markdown-image:\(self.item.id)"
            let label = self.item.label.isEmpty ? String(localized: "Photo") : self.item.label
            Button {
                ChatImageViewerController.present(
                    items: ChatImageViewerItem.viewerItems([], opening: id, label: label),
                    artifactId: id,
                    thumbnail: image,
                    load: { _ in .data(OpenClawChatMediaData(data: data, mimeType: mime)) })
            } label: {
                ChatImageViewerThumbnail(image: image, artifactId: id, fillsProposal: true)
                    .aspectRatio(image.size.width / max(1, image.size.height), contentMode: .fit)
                    .frame(maxWidth: min(240, image.size.width))
                    .clipShape(.rect(cornerRadius: 18))
                    .overlay { RoundedRectangle(cornerRadius: 18).strokeBorder(.primary.opacity(0.12), lineWidth: 0.5) }
                    .allowsHitTesting(false)
                    .overlay { Color.clear.contentShape(.rect(cornerRadius: 18)) }
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text(verbatim: label))
            .accessibilityHint("Open photo")
        } else {
            Label {
                Text(verbatim: self.item.label.isEmpty ? String(localized: "Image") : self.item.label)
                    .font(OpenClawChatTypography.footnote)
            } icon: { Image(systemName: "photo.badge.exclamationmark") }
                .foregroundStyle(.secondary)
        }
    }
}
#endif
