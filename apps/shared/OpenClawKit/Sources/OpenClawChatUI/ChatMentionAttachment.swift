#if os(iOS)
import SwiftUI
import UIKit

final class ChatMentionAttachment: NSTextAttachment {
    let pick: ChatMentionPick

    @MainActor
    init(pick: ChatMentionPick, font: UIFont, dark: Bool, accent: Color?) {
        self.pick = pick
        super.init(data: nil, ofType: nil)
        let image = ChatInlineGlyph.person(
            pick.name,
            profileID: pick.profileID,
            font: font,
            dark: dark,
            accent: accent)
        self.image = image
        accessibilityLabel = pick.token
        let offset = ChatInlineGlyph.initialsBaselineOffset(side: image.size.height, cap: font.capHeight)
        bounds = CGRect(origin: CGPoint(x: 0, y: offset), size: image.size)
    }

    required init?(coder _: NSCoder) {
        nil
    }
}

extension NSAttributedString {
    @MainActor
    func mentionDraft() -> (text: String, picks: [ChatMentionPick]) {
        let raw = string as NSString
        var text = ""
        var picks: [ChatMentionPick] = []
        enumerateAttribute(.attachment, in: NSRange(location: 0, length: length)) { value, range, _ in
            if let attachment = value as? ChatMentionAttachment {
                let pick = attachment.pick
                picks.append(pick.shifted(by: text.utf16.count - pick.start))
                text += pick.token
            } else {
                text += raw.substring(with: range)
            }
        }
        return (text, picks)
    }
}

extension ChatInlineGlyph {
    private static let personCache: NSCache<NSString, UIImage> = {
        let cache = NSCache<NSString, UIImage>()
        cache.countLimit = 128
        cache.totalCostLimit = 4 * 1024 * 1024
        return cache
    }()

    static func person(_ name: String, profileID: String, font: UIFont, dark: Bool, accent: Color?) -> UIImage {
        let format = UIGraphicsImageRendererFormat.preferred()
        let fontKey = "\(font.fontName)/\(font.pointSize)/\(font.fontDescriptor.hashValue)"
        let key = "\(profileID)/\(name)/\(fontKey)/\(dark)/\(accent?.hashValue ?? 0)/\(format.scale)" as NSString
        if let cached = self.personCache.object(forKey: key) {
            return cached
        }
        let scheme: ColorScheme = dark ? .dark : .light
        let image = self.renderPerson(
            name,
            profileID: profileID,
            font: font,
            scheme: scheme,
            accent: accent,
            format: format)
        let cost = image.cgImage.map { $0.bytesPerRow * $0.height } ?? 0
        self.personCache.setObject(image, forKey: key, cost: cost)
        return image
    }

    private static func renderPerson(
        _ name: String,
        profileID: String,
        font: UIFont,
        scheme: ColorScheme,
        accent: Color?,
        format: UIGraphicsImageRendererFormat) -> UIImage
    {
        let height = ceil(font.lineHeight)
        let side = (height * 0.8).rounded()
        let inset = (height - side) / 2
        let labelX = inset + side + height * 0.18
        let label = NSAttributedString(string: name, attributes: [
            .font: font,
            .foregroundColor: UIColor(OpenClawChatTheme.messageLink(in: scheme, accent: accent)),
        ])
        let width = min(ceil(label.size().width + labelX + height * 0.2), 240)
        let bounds = CGRect(x: 0, y: 0, width: width, height: height)
        let hue = OpenClawChatParticipantColors.hue(for: profileID)
        let avatarName = ChatHumanMentions.avatarName(name, profileID: profileID)
        let initials = self.initialsImage(avatarName, hue: hue, side: side)
        return UIGraphicsImageRenderer(size: bounds.size, format: format).image { _ in
            UIColor(OpenClawChatTheme.resourceSurface(in: scheme, accent: accent)).setFill()
            UIBezierPath(roundedRect: bounds, cornerRadius: OpenClawChatTypography.Reading.inlineCodeRadius).fill()
            initials.draw(at: CGPoint(x: inset, y: inset))
            label.draw(
                with: CGRect(x: labelX, y: 0, width: width - labelX - height * 0.15, height: height),
                options: [.truncatesLastVisibleLine, .usesLineFragmentOrigin],
                context: nil)
        }.withRenderingMode(.alwaysOriginal)
    }
}
#endif
