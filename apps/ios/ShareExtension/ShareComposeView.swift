import OpenClawKit
import UIKit

/// What the share sheet received, ready to draw.
enum ShareAttachmentPreview {
    case link(title: String, domain: String)
    case photos([UIImage])
    case document(name: String, detail: String, firstPage: UIImage?)
}

/// Compose card for the share extension: who receives the share, which conversation,
/// what is attached, and the message.
final class ShareComposeView: UIView, UITextViewDelegate {
    private enum Metric {
        static let pagePadding: CGFloat = 16
        static let closeSize: CGFloat = 44
        static let avatarSize: CGFloat = 28
        static let cardRadius: CGFloat = 26
        static let rowHeight: CGFloat = 52
        static let chipHeight: CGFloat = 32
        static let inset: CGFloat = 14
        static let attachmentRadius: CGFloat = 14
        static let photoSize: CGFloat = 84
        static let linkThumbSize: CGFloat = 44
        static let controlSize: CGFloat = 44
        static let footerInset: CGFloat = 4
    }

    var onSend: (() -> Void)?
    var onCancel: (() -> Void)?

    var draftText: String {
        self.textView.text ?? ""
    }

    private let closeButton = UIButton(configuration: .glass())
    private let avatarView = UIImageView()
    private let badgeLabel = UILabel()
    private var showsAppMark = true
    private let nameLabel = UILabel()
    private let card = UIView()
    private let toLabel = UILabel()
    private let chipScroll = UIScrollView()
    private let chipStack = UIStackView()
    private let chipFade = CAGradientLayer()
    private let rowDivider = UIView()
    private let attachmentHost = UIView()
    private let linkThumb = UIImageView()
    private let textView = ShareTextView()
    private let placeholderLabel = UILabel()
    private let micView = UIImageView()
    private let sendButton = ShareSendDisc()
    private let statusStack = UIStackView()
    private let statusIcon = UIImageView()
    private let statusLabel = UILabel()

    private var status: ShareComposeStatus = .preparing
    private var hasAttachment = false
    /// While sending, the field ignores edits instead of becoming non-editable, which would close the keyboard.
    private var acceptsEdits = false
    private var choices: [ShareDestinationChoice] = []
    private var chipButtons: [(ShareChipButton, String?)] = []
    /// nil is an explicit new chat; a removed key stays unselected until another chip is tapped.
    private(set) var selectedKey: String?
    private var textTopToAttachment: NSLayoutConstraint?
    private var textTopToRow: NSLayoutConstraint?
    private var rowHeight: NSLayoutConstraint?

    override init(frame: CGRect) {
        super.init(frame: frame)
        self.configureSubviews()
        self.installLayout()
        self.apply(.preparing)
        self.registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (self: Self, _) in
            self.refreshLayerColors()
        }
        self.registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (self: Self, _) in
            self.rebuildChips()
        }
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let bounds = self.chipScroll.bounds
        self.chipFade.frame = bounds
        // Fade an edge only while more chips are hidden past it.
        let offset = self.chipScroll.contentOffset.x
        let hasMore = self.chipScroll.contentSize.width - offset > bounds.width + 1
        let lead: NSNumber = offset > 1 ? 0.08 : 0
        self.chipFade.locations = [0, lead, hasMore ? 0.84 : 1, 1]
    }

    // MARK: - Content

    func setRecipient(_ look: ShareRecipientLook) {
        var look = look
        if case let .avatar(_, data) = look, UIImage(data: data) == nil {
            // An unreadable image is not the agent's avatar: the app stands in, never the app's icon with the agent's
            // name.
            look = .app
        }
        let name: String
        self.badgeLabel.isHidden = true
        switch look {
        case let .avatar(agentName, data):
            name = agentName
            self.showsAppMark = false
            self.avatarView.image = UIImage(data: data)
            self.avatarView.backgroundColor = nil
            self.avatarView.layer.cornerRadius = Metric.avatarSize / 2
            self.avatarView.layer.borderWidth = 0
        case let .badge(agentName, text):
            // The same emoji or initials the app draws for an agent without an image.
            name = agentName
            self.showsAppMark = false
            self.avatarView.image = nil
            self.avatarView.backgroundColor = OpenClawIOSBrand.raisedSurface
            self.avatarView.layer.cornerRadius = Metric.avatarSize / 2
            self.avatarView.layer.borderWidth = 1
            self.badgeLabel.text = text
            self.badgeLabel.isHidden = false
        case .app:
            name = "OpenClaw"
            self.showsAppMark = true
            self.avatarView.image = UIImage(named: "ShareAppMark")
            self.avatarView.backgroundColor = nil
            self.avatarView.layer.cornerRadius = 6.5
            self.avatarView.layer.borderWidth = 0.5
        }
        self.refreshLayerColors()
        self.nameLabel.text = name
        self.placeholderLabel.text = String(
            format: NSLocalizedString("Message %@", comment: "Share extension message placeholder naming the agent"),
            name)
        self.textView.accessibilityHint = self.placeholderLabel.text
    }

    func setDestinations(_ choices: [ShareDestinationChoice], selectedKey: String?) {
        self.choices = choices
        self.selectedKey = selectedKey
        self.rebuildChips()
    }

    func setDraft(_ text: String) {
        self.textView.text = text
        self.draftDidChange()
    }

    func setAttachment(_ preview: ShareAttachmentPreview?) {
        for view in self.attachmentHost.subviews {
            view.removeFromSuperview()
        }
        self.hasAttachment = preview != nil
        self.attachmentHost.isHidden = preview == nil
        self.textTopToAttachment?.isActive = preview != nil
        self.textTopToRow?.isActive = preview == nil
        guard let preview else { return self.updateControls() }
        let content: UIView = switch preview {
        case let .link(title, domain): self.linkCard(title: title, domain: domain)
        case let .photos(images): self.photoRow(images)
        case let .document(name, detail, firstPage): self.documentCard(name: name, detail: detail, page: firstPage)
        }
        content.translatesAutoresizingMaskIntoConstraints = false
        self.attachmentHost.addSubview(content)
        // Cards span the row so a long title can use the width; photos keep their size.
        let trailing = if case .photos = preview {
            content.trailingAnchor.constraint(lessThanOrEqualTo: self.attachmentHost.trailingAnchor)
        } else {
            content.trailingAnchor.constraint(equalTo: self.attachmentHost.trailingAnchor)
        }
        NSLayoutConstraint.activate([
            content.topAnchor.constraint(equalTo: self.attachmentHost.topAnchor),
            content.bottomAnchor.constraint(equalTo: self.attachmentHost.bottomAnchor),
            content.leadingAnchor.constraint(equalTo: self.attachmentHost.leadingAnchor),
            trailing,
        ])
        self.updateControls()
    }

    /// The page image arrives after the card; the card keeps its size.
    func setLinkImage(_ image: UIImage) {
        UIView.transition(with: self.linkThumb, duration: 0.2, options: .transitionCrossDissolve) {
            self.linkThumb.image = image
            self.linkThumb.contentMode = .scaleAspectFill
            self.linkThumb.tintColor = nil
        }
    }

    func apply(_ status: ShareComposeStatus) {
        self.status = status
        switch status {
        case .preparing, .ready:
            self.hideStatus()
            self.sendButton.phase = .idle
        case .sending:
            self.hideStatus()
            self.sendButton.phase = .sending
        case .sent:
            self.hideStatus()
            self.sendButton.phase = .sent
            UIAccessibility.post(
                notification: .announcement,
                argument: NSLocalizedString("Sent", comment: "Share extension success announcement"))
        case let .missingDestination(message), let .blocked(message), let .failed(message):
            if case .missingDestination = status {
                self.choices.removeAll { $0.sessionKey == self.selectedKey }
                self.rebuildChips()
            }
            self.sendButton.phase = .idle
            self.showStatus(message)
        }
        self.updateControls()
    }

    func focusDraft() {
        self.textView.becomeFirstResponder()
    }

    func textViewDidChange(_ textView: UITextView) {
        self.draftDidChange()
    }

    func textView(_ textView: UITextView, shouldChangeTextIn range: NSRange, replacementText text: String) -> Bool {
        self.acceptsEdits
    }

    private func draftDidChange() {
        if case .failed = self.status {
            // Stale failure feedback confuses fresh edits; clear it once typing resumes.
            self.apply(.ready)
            return
        }
        self.updateControls()
    }

    private func updateControls() {
        let hasDraftText = !self.draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let controls = ShareComposeControlState.resolve(
            status: self.status,
            hasDraftText: hasDraftText,
            hasAttachments: self.hasAttachment)
        self.sendButton.isEnabled = controls.isSendEnabled
        self.closeButton.isEnabled = controls.isCancelEnabled
        self.acceptsEdits = controls.isEditable
        self.placeholderLabel.isHidden = !self.draftText.isEmpty
        let locked = !controls.isCancelEnabled
        self.chipStack.isUserInteractionEnabled = !locked
        self.chipScroll.alpha = locked ? 0.55 : 1
        self.toLabel.alpha = locked ? 0.55 : 1
        self.textView.alpha = locked ? 0.45 : 1
        // The caret would keep blinking in a field that no longer takes edits.
        self.textView.showsCaret = controls.isEditable
    }

    private func showStatus(_ text: String) {
        self.statusLabel.text = text
        self.statusStack.isHidden = false
        UIAccessibility.post(notification: .announcement, argument: text)
    }

    private func hideStatus() {
        self.statusStack.isHidden = true
    }

    // MARK: - Destinations

    private func rebuildChips() {
        for view in self.chipStack.arrangedSubviews {
            view.removeFromSuperview()
        }
        self.chipButtons = []
        // Without a saved Gateway route there is no conversation to pick.
        let hasDestinations = !self.choices.isEmpty
        for view in [self.toLabel, self.chipScroll, self.rowDivider] {
            view.isHidden = !hasDestinations
        }
        self.rowHeight?.constant = hasDestinations ? Self.scaled(Metric.rowHeight) : 0
        guard hasDestinations else { return }
        let keys: [String?] = [nil] + self.choices.map(\.sessionKey)
        for key in keys {
            let button = self.makeChip(key: key)
            self.chipButtons.append((button, key))
            self.chipStack.addArrangedSubview(button)
        }
        self.styleChips()
        self.setNeedsLayout()
    }

    /// Selection restyles the chips in place, so the row keeps its scroll position and order.
    private func styleChips() {
        for (button, key) in self.chipButtons {
            let selected = key == self.selectedKey
            var configuration = UIButton.Configuration.filled()
            configuration.cornerStyle = .capsule
            configuration.baseBackgroundColor = selected ? OpenClawIOSBrand.prominentFill : ShareColor.chipFill
            configuration.baseForegroundColor = selected
                ? OpenClawIOSBrand.prominentForeground : ShareColor.strongText
            configuration.background.strokeColor = selected ? .clear : ShareColor.chipStroke
            configuration.background.strokeWidth = selected ? 0 : 0.5
            configuration.titleLineBreakMode = .byTruncatingTail
            let title = key.flatMap { key in self.choices.first { $0.sessionKey == key }?.title }
                ?? (selected ? NSLocalizedString(
                    "New Session",
                    comment: "Share extension chip that starts a new session") : nil)
            if key == nil {
                configuration.image = UIImage(
                    systemName: "plus",
                    withConfiguration: UIImage.SymbolConfiguration(pointSize: 12, weight: .semibold))
                configuration.imagePadding = 6
            }
            if let title {
                var text = AttributedString(title)
                text.font = ShareType.chip
                configuration.attributedTitle = text
                configuration.contentInsets = NSDirectionalEdgeInsets(
                    top: 0, leading: key == nil ? 10 : 12, bottom: 0, trailing: 12)
            } else {
                configuration.contentInsets = .zero
            }
            button.configuration = configuration
            button.roundWidth?.isActive = title == nil
            if selected {
                button.accessibilityTraits.insert(.selected)
            } else {
                button.accessibilityTraits.remove(.selected)
            }
        }
    }

    private func makeChip(key: String?) -> ShareChipButton {
        let button = ShareChipButton(configuration: .filled())
        button.translatesAutoresizingMaskIntoConstraints = false
        let height = Self.scaled(Metric.chipHeight)
        button.heightAnchor.constraint(equalToConstant: height).isActive = true
        if key == nil {
            button.roundWidth = button.widthAnchor.constraint(equalToConstant: height)
            button.accessibilityLabel = NSLocalizedString(
                "New Session",
                comment: "Share extension chip that starts a new session")
        } else {
            button.widthAnchor.constraint(lessThanOrEqualToConstant: 220).isActive = true
        }
        button.accessibilityIdentifier = key.map { "share-compose.destination.\($0)" } ?? "share-compose.new-session"
        button.addAction(UIAction { [weak self] _ in
            guard let self, self.selectedKey != key else { return }
            self.selectedKey = key
            if case .missingDestination = self.status { self.apply(.ready) }
            UIView.performWithoutAnimation {
                self.styleChips()
                self.layoutIfNeeded()
            }
            self.revealSelectedChip()
        }, for: .touchUpInside)
        return button
    }

    /// A chip picked at the faded edge slides fully into view, with the row's inset after it.
    private func revealSelectedChip() {
        guard let selected = self.chipButtons.first(where: { $0.1 == self.selectedKey })?.0 else { return }
        let frame = selected.convert(selected.bounds, to: self.chipScroll)
        let visible = self.chipScroll.bounds
        let maxOffset = max(self.chipScroll.contentSize.width - visible.width, 0)
        var x = self.chipScroll.contentOffset.x
        if frame.maxX + Metric.inset > visible.maxX {
            x = frame.maxX + Metric.inset - visible.width
        } else if frame.minX < visible.minX {
            x = frame.minX - Metric.inset
        }
        self.chipScroll.setContentOffset(CGPoint(x: min(max(x, 0), maxOffset), y: 0), animated: true)
    }

    private static func scaled(_ value: CGFloat) -> CGFloat {
        UIFontMetrics(forTextStyle: .subheadline).scaledValue(for: value)
    }

    // MARK: - Attachments

    private func linkCard(title: String, domain: String) -> UIView {
        let card = UIView()
        card.backgroundColor = ShareColor.chipFill
        card.layer.cornerRadius = Metric.attachmentRadius
        card.layer.cornerCurve = .continuous
        card.layer.borderWidth = 0.5
        card.layer.borderColor = ShareColor.chipStroke.cgColor

        self.linkThumb.image = UIImage(systemName: "link")
        self.linkThumb.tintColor = OpenClawIOSBrand.secondaryText
        self.linkThumb.contentMode = .center
        self.linkThumb.backgroundColor = OpenClawIOSBrand.raisedSurface
        self.linkThumb.clipsToBounds = true
        self.linkThumb.layer.cornerRadius = 6
        self.linkThumb.layer.cornerCurve = .continuous

        let titleLabel = self.label(title, font: ShareType.cardTitle, color: ShareColor.strongText)
        let domainLabel = self.label(domain, font: ShareType.caption, color: OpenClawIOSBrand.secondaryText)
        let globe = UIImageView(image: UIImage(
            systemName: "globe",
            withConfiguration: UIImage.SymbolConfiguration(font: ShareType.caption, scale: .small)))
        globe.tintColor = OpenClawIOSBrand.secondaryText
        let domainRow = UIStackView(arrangedSubviews: [globe, domainLabel])
        domainRow.spacing = 4
        domainRow.alignment = .center
        let text = UIStackView(arrangedSubviews: [titleLabel, domainRow])
        text.axis = .vertical
        text.spacing = 2
        text.alignment = .leading
        let row = UIStackView(arrangedSubviews: [self.linkThumb, text])
        row.spacing = 12
        row.alignment = .center
        row.isLayoutMarginsRelativeArrangement = true
        row.directionalLayoutMargins = NSDirectionalEdgeInsets(top: 8, leading: 8, bottom: 8, trailing: 12)
        self.pin(row, in: card)
        NSLayoutConstraint.activate([
            self.linkThumb.widthAnchor.constraint(equalToConstant: Metric.linkThumbSize),
            self.linkThumb.heightAnchor.constraint(equalToConstant: Metric.linkThumbSize),
        ])
        card.isAccessibilityElement = true
        card.accessibilityLabel = "\(title), \(domain)"
        return card
    }

    private func photoRow(_ images: [UIImage]) -> UIView {
        let row = UIStackView()
        row.spacing = 8
        for image in images {
            let tile = UIImageView(image: image)
            tile.contentMode = .scaleAspectFill
            tile.clipsToBounds = true
            tile.layer.cornerRadius = Metric.attachmentRadius
            tile.layer.cornerCurve = .continuous
            tile.layer.borderWidth = 0.5
            tile.layer.borderColor = ShareColor.imageStroke.cgColor
            tile.translatesAutoresizingMaskIntoConstraints = false
            tile.widthAnchor.constraint(equalToConstant: Metric.photoSize).isActive = true
            tile.heightAnchor.constraint(equalToConstant: Metric.photoSize).isActive = true
            tile.isAccessibilityElement = true
            tile.accessibilityLabel = NSLocalizedString("Photo", comment: "Share extension attached photo")
            row.addArrangedSubview(tile)
        }
        return row
    }

    private func documentCard(name: String, detail: String, page: UIImage?) -> UIView {
        let card = UIView()
        card.backgroundColor = ShareColor.chipFill
        card.layer.cornerRadius = Metric.attachmentRadius
        card.layer.cornerCurve = .continuous
        card.layer.borderWidth = 0.5
        card.layer.borderColor = ShareColor.chipStroke.cgColor

        let paper = UIImageView(image: page ?? UIImage(systemName: "doc.text"))
        paper.contentMode = page == nil ? .center : .scaleAspectFill
        paper.tintColor = OpenClawIOSBrand.secondaryText
        paper.backgroundColor = page == nil ? OpenClawIOSBrand.raisedSurface : .white
        paper.clipsToBounds = true
        paper.layer.cornerRadius = 4
        paper.layer.borderWidth = 0.5
        paper.layer.borderColor = ShareColor.imageStroke.cgColor
        let nameLabel = self.label(name, font: ShareType.cardTitle, color: ShareColor.strongText)
        nameLabel.lineBreakMode = .byTruncatingMiddle
        let detailLabel = self.label(detail, font: ShareType.caption, color: OpenClawIOSBrand.secondaryText)
        let text = UIStackView(arrangedSubviews: [nameLabel, detailLabel])
        text.axis = .vertical
        text.spacing = 2
        let row = UIStackView(arrangedSubviews: [paper, text])
        row.spacing = 12
        row.alignment = .center
        row.isLayoutMarginsRelativeArrangement = true
        row.directionalLayoutMargins = NSDirectionalEdgeInsets(top: 8, leading: 12, bottom: 8, trailing: 14)
        self.pin(row, in: card)
        NSLayoutConstraint.activate([
            paper.widthAnchor.constraint(equalToConstant: 34),
            paper.heightAnchor.constraint(equalToConstant: 44),
        ])
        card.isAccessibilityElement = true
        card.accessibilityLabel = "\(name), \(detail)"
        return card
    }

    private func label(_ text: String, font: UIFont, color: UIColor) -> UILabel {
        let label = UILabel()
        label.text = text
        label.font = font
        label.textColor = color
        label.adjustsFontForContentSizeCategory = true
        label.numberOfLines = 1
        label.lineBreakMode = .byTruncatingTail
        label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        return label
    }

    private func pin(_ child: UIView, in parent: UIView) {
        child.translatesAutoresizingMaskIntoConstraints = false
        parent.addSubview(child)
        NSLayoutConstraint.activate([
            child.topAnchor.constraint(equalTo: parent.topAnchor),
            child.bottomAnchor.constraint(equalTo: parent.bottomAnchor),
            child.leadingAnchor.constraint(equalTo: parent.leadingAnchor),
            child.trailingAnchor.constraint(equalTo: parent.trailingAnchor),
        ])
    }

    // MARK: - Setup

    private func configureSubviews() {
        self.backgroundColor = OpenClawIOSBrand.canvas

        var close = UIButton.Configuration.glass()
        close.cornerStyle = .capsule
        close.image = UIImage(
            systemName: "xmark",
            withConfiguration: UIImage.SymbolConfiguration(pointSize: 15, weight: .semibold))
        close.baseForegroundColor = ShareColor.strongText
        self.closeButton.configuration = close
        self.closeButton.accessibilityLabel = NSLocalizedString("Cancel", comment: "Share extension cancel action")
        self.closeButton.accessibilityIdentifier = "share-compose.cancel"
        self.closeButton.addAction(UIAction { [weak self] _ in self?.onCancel?() }, for: .touchUpInside)

        self.avatarView.contentMode = .scaleAspectFill
        self.avatarView.clipsToBounds = true
        self.avatarView.layer.cornerCurve = .continuous
        self.avatarView.isAccessibilityElement = false
        self.badgeLabel.font = ShareType.badge
        self.badgeLabel.adjustsFontForContentSizeCategory = false
        self.badgeLabel.textColor = ShareColor.strongText
        self.badgeLabel.textAlignment = .center
        self.badgeLabel.adjustsFontSizeToFitWidth = true
        self.badgeLabel.minimumScaleFactor = 0.65
        self.badgeLabel.isAccessibilityElement = false
        self.badgeLabel.isHidden = true
        self.nameLabel.font = ShareType.title
        self.nameLabel.adjustsFontForContentSizeCategory = true
        self.nameLabel.textColor = ShareColor.strongText
        self.nameLabel.accessibilityTraits.insert(.header)
        self.nameLabel.text = "OpenClaw"

        self.card.backgroundColor = OpenClawIOSBrand.raisedSurface
        self.card.layer.cornerRadius = Metric.cardRadius
        self.card.layer.cornerCurve = .continuous
        self.card.layer.borderWidth = 0.5
        self.card.layer.borderColor = OpenClawIOSBrand.border.cgColor
        self.card.clipsToBounds = true

        self.toLabel.text = NSLocalizedString("To", comment: "Share extension label before the destination sessions")
        self.toLabel.font = ShareType.label
        self.toLabel.adjustsFontForContentSizeCategory = true
        self.toLabel.textColor = OpenClawIOSBrand.secondaryText
        self.toLabel.isAccessibilityElement = false
        self.chipScroll.showsHorizontalScrollIndicator = false
        self.chipScroll.alwaysBounceHorizontal = true
        self.chipScroll.clipsToBounds = true
        self.chipScroll.accessibilityLabel = NSLocalizedString(
            "Send to",
            comment: "Share extension accessibility label for the destination sessions")
        self.chipStack.axis = .horizontal
        self.chipStack.spacing = 8
        self.chipStack.alignment = .center
        self.chipFade.colors = [
            UIColor.clear.cgColor,
            UIColor.black.cgColor,
            UIColor.black.cgColor,
            UIColor.clear.cgColor,
        ]
        self.chipFade.startPoint = CGPoint(x: 0, y: 0.5)
        self.chipFade.endPoint = CGPoint(x: 1, y: 0.5)
        self.chipScroll.layer.mask = self.chipFade
        self.rowDivider.backgroundColor = OpenClawIOSBrand.border

        self.textView.font = ShareType.body
        self.textView.adjustsFontForContentSizeCategory = true
        self.textView.textColor = ShareColor.strongText
        self.textView.backgroundColor = .clear
        self.textView.textContainerInset = UIEdgeInsets(top: 0, left: Metric.inset, bottom: 8, right: Metric.inset)
        self.textView.textContainer.lineFragmentPadding = 0
        self.textView.tintColor = OpenClawIOSBrand.accent
        self.textView.delegate = self
        self.textView.accessibilityIdentifier = "share-compose.draft"
        self.placeholderLabel.font = ShareType.body
        self.placeholderLabel.adjustsFontForContentSizeCategory = true
        self.placeholderLabel.textColor = OpenClawIOSBrand.tertiaryText
        self.placeholderLabel.isAccessibilityElement = false

        // The mic icon is a placeholder and does nothing yet; dictation comes with the redesigned composer.
        self.micView.image = UIImage(
            systemName: "mic",
            withConfiguration: UIImage.SymbolConfiguration(pointSize: 17, weight: .medium))
        self.micView.tintColor = ShareColor.footerInk
        self.micView.contentMode = .center
        self.micView.isAccessibilityElement = false

        self.sendButton.accessibilityIdentifier = "share-compose.send"
        self.sendButton.accessibilityLabel = NSLocalizedString("Send", comment: "Share extension send action")
        self.sendButton.addAction(UIAction { [weak self] _ in self?.onSend?() }, for: .touchUpInside)

        self.statusIcon.image = UIImage(systemName: "exclamationmark.triangle.fill")
        self.statusIcon.tintColor = ShareColor.warning
        self.statusIcon.preferredSymbolConfiguration = UIImage.SymbolConfiguration(font: ShareType.caption)
        self.statusIcon.setContentHuggingPriority(.required, for: .horizontal)
        self.statusLabel.font = ShareType.caption
        self.statusLabel.adjustsFontForContentSizeCategory = true
        self.statusLabel.textColor = OpenClawIOSBrand.secondaryText
        self.statusLabel.numberOfLines = 0
        self.statusStack.axis = .horizontal
        self.statusStack.spacing = 6
        self.statusStack.alignment = .firstBaseline
        self.statusStack.isHidden = true
    }

    private func installLayout() {
        let titleStack = UIStackView(arrangedSubviews: [self.avatarHolder(), self.nameLabel])
        titleStack.spacing = 9
        titleStack.alignment = .center
        self.statusStack.addArrangedSubview(self.statusIcon)
        self.statusStack.addArrangedSubview(self.statusLabel)

        let footer = UIStackView(arrangedSubviews: [self.micView, self.sendButton])
        footer.spacing = 0
        footer.alignment = .center

        self.chipScroll.addSubview(self.chipStack)
        self.textView.addSubview(self.placeholderLabel)
        for view in [self.toLabel, self.chipScroll, self.rowDivider, self.attachmentHost, self.textView, footer] {
            self.card.addSubview(view)
        }
        let column = UIStackView(arrangedSubviews: [self.card, self.statusStack])
        column.axis = .vertical
        column.spacing = 10
        for view in [self.closeButton, titleStack, column] {
            self.addSubview(view)
        }

        for view in [
            self.closeButton, titleStack, column, self.toLabel, self.chipScroll, self.chipStack,
            self.rowDivider, self.attachmentHost, self.textView, self.placeholderLabel, footer,
            self.micView, self.sendButton,
        ] {
            view.translatesAutoresizingMaskIntoConstraints = false
        }

        self.textTopToAttachment = self.textView.topAnchor.constraint(
            equalTo: self.attachmentHost.bottomAnchor,
            constant: Metric.inset)
        self.textTopToRow = self.textView.topAnchor.constraint(
            equalTo: self.rowDivider.bottomAnchor,
            constant: Metric.inset)
        self.textTopToRow?.isActive = true
        self.attachmentHost.isHidden = true

        self.rowHeight = self.chipScroll.heightAnchor.constraint(equalToConstant: Metric.rowHeight)
        self.rowHeight?.isActive = true
        let keyboard = self.keyboardLayoutGuide
        keyboard.usesBottomSafeArea = true
        NSLayoutConstraint.activate([
            self.closeButton.leadingAnchor.constraint(equalTo: self.leadingAnchor, constant: Metric.pagePadding),
            self.closeButton.topAnchor.constraint(equalTo: self.safeAreaLayoutGuide.topAnchor, constant: 10),
            self.closeButton.widthAnchor.constraint(equalToConstant: Metric.closeSize),
            self.closeButton.heightAnchor.constraint(equalToConstant: Metric.closeSize),

            titleStack.centerXAnchor.constraint(equalTo: self.centerXAnchor),
            titleStack.centerYAnchor.constraint(equalTo: self.closeButton.centerYAnchor),
            titleStack.leadingAnchor.constraint(
                greaterThanOrEqualTo: self.closeButton.trailingAnchor,
                constant: 8),
            titleStack.trailingAnchor.constraint(
                lessThanOrEqualTo: self.trailingAnchor,
                constant: -(Metric.pagePadding + Metric.closeSize + 8)),

            column.topAnchor.constraint(equalTo: self.closeButton.bottomAnchor, constant: 12),
            column.leadingAnchor.constraint(equalTo: self.leadingAnchor, constant: Metric.pagePadding),
            column.trailingAnchor.constraint(equalTo: self.trailingAnchor, constant: -Metric.pagePadding),
            column.bottomAnchor.constraint(equalTo: keyboard.topAnchor, constant: -12),

            self.toLabel.leadingAnchor.constraint(equalTo: self.card.leadingAnchor, constant: Metric.inset),
            self.toLabel.centerYAnchor.constraint(equalTo: self.chipScroll.centerYAnchor),
            self.chipScroll.topAnchor.constraint(equalTo: self.card.topAnchor),
            self.chipScroll.leadingAnchor.constraint(equalTo: self.toLabel.trailingAnchor, constant: 10),
            self.chipScroll.trailingAnchor.constraint(equalTo: self.card.trailingAnchor),
            self.chipStack.leadingAnchor.constraint(equalTo: self.chipScroll.contentLayoutGuide.leadingAnchor),
            self.chipStack.trailingAnchor.constraint(
                equalTo: self.chipScroll.contentLayoutGuide.trailingAnchor,
                constant: -Metric.inset),
            self.chipStack.topAnchor.constraint(equalTo: self.chipScroll.contentLayoutGuide.topAnchor),
            self.chipStack.bottomAnchor.constraint(equalTo: self.chipScroll.contentLayoutGuide.bottomAnchor),
            self.chipStack.heightAnchor.constraint(equalTo: self.chipScroll.frameLayoutGuide.heightAnchor),

            self.rowDivider.topAnchor.constraint(equalTo: self.chipScroll.bottomAnchor),
            self.rowDivider.leadingAnchor.constraint(equalTo: self.card.leadingAnchor),
            self.rowDivider.trailingAnchor.constraint(equalTo: self.card.trailingAnchor),
            self.rowDivider.heightAnchor.constraint(equalToConstant: 0.5),

            self.attachmentHost.topAnchor.constraint(equalTo: self.rowDivider.bottomAnchor, constant: 12),
            self.attachmentHost.leadingAnchor.constraint(equalTo: self.card.leadingAnchor, constant: 12),
            self.attachmentHost.trailingAnchor.constraint(equalTo: self.card.trailingAnchor, constant: -12),

            self.textView.leadingAnchor.constraint(equalTo: self.card.leadingAnchor),
            self.textView.trailingAnchor.constraint(equalTo: self.card.trailingAnchor),
            self.textView.bottomAnchor.constraint(equalTo: footer.topAnchor),
            self.textView.heightAnchor.constraint(greaterThanOrEqualToConstant: 44),

            self.placeholderLabel.topAnchor.constraint(equalTo: self.textView.frameLayoutGuide.topAnchor),
            self.placeholderLabel.leadingAnchor.constraint(
                equalTo: self.textView.frameLayoutGuide.leadingAnchor,
                constant: Metric.inset),
            self.placeholderLabel.trailingAnchor.constraint(
                lessThanOrEqualTo: self.textView.frameLayoutGuide.trailingAnchor,
                constant: -Metric.inset),

            footer.trailingAnchor.constraint(equalTo: self.card.trailingAnchor, constant: -Metric.footerInset),
            footer.bottomAnchor.constraint(equalTo: self.card.bottomAnchor, constant: -Metric.footerInset),
            self.micView.widthAnchor.constraint(equalToConstant: 36),
            self.micView.heightAnchor.constraint(equalToConstant: Metric.controlSize),
            self.sendButton.widthAnchor.constraint(equalToConstant: Metric.controlSize),
            self.sendButton.heightAnchor.constraint(equalToConstant: Metric.controlSize),
        ])
        self.statusStack.isLayoutMarginsRelativeArrangement = true
        self.statusStack.directionalLayoutMargins = NSDirectionalEdgeInsets(top: 0, leading: 4, bottom: 0, trailing: 4)
        self.chipScroll.delegate = self
    }

    private func avatarHolder() -> UIView {
        let holder = UIView()
        holder.translatesAutoresizingMaskIntoConstraints = false
        for view in [self.avatarView, self.badgeLabel] {
            view.translatesAutoresizingMaskIntoConstraints = false
            holder.addSubview(view)
        }
        NSLayoutConstraint.activate([
            holder.widthAnchor.constraint(equalToConstant: Metric.avatarSize),
            holder.heightAnchor.constraint(equalToConstant: Metric.avatarSize),
            self.avatarView.topAnchor.constraint(equalTo: holder.topAnchor),
            self.avatarView.leadingAnchor.constraint(equalTo: holder.leadingAnchor),
            self.avatarView.widthAnchor.constraint(equalToConstant: Metric.avatarSize),
            self.avatarView.heightAnchor.constraint(equalToConstant: Metric.avatarSize),
            self.badgeLabel.centerXAnchor.constraint(equalTo: holder.centerXAnchor),
            self.badgeLabel.centerYAnchor.constraint(equalTo: holder.centerYAnchor),
            self.badgeLabel.widthAnchor.constraint(equalToConstant: Metric.avatarSize - 6),
        ])
        return holder
    }

    /// Layer colors do not update for light and dark mode on their own.
    private func refreshLayerColors() {
        self.card.layer.borderColor = OpenClawIOSBrand.border.cgColor
        self.avatarView.layer.borderColor = (self.showsAppMark ? ShareColor.imageStroke : OpenClawIOSBrand.border)
            .cgColor
        for view in self.attachmentHost.subviews {
            self.refreshBorders(in: view)
        }
    }

    private func refreshBorders(in view: UIView) {
        if view.layer.borderWidth > 0 {
            view.layer.borderColor = (view is UIImageView ? ShareColor.imageStroke : ShareColor.chipStroke).cgColor
        }
        for child in view.subviews {
            self.refreshBorders(in: child)
        }
    }
}

extension ShareComposeView: UIScrollViewDelegate {
    func scrollViewDidScroll(_ scrollView: UIScrollView) {
        self.setNeedsLayout()
    }
}

/// Colors this sheet needs beyond the shared brand tokens, derived from them.
enum ShareColor {
    static let strongText = UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 243 / 255, green: 243 / 255, blue: 238 / 255, alpha: 1)
            : UIColor(red: 32 / 255, green: 32 / 255, blue: 30 / 255, alpha: 1)
    }

    static let chipFill = UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(white: 1, alpha: 0.07)
            : UIColor(red: 239 / 255, green: 238 / 255, blue: 237 / 255, alpha: 1)
    }

    static let chipStroke = UIColor { traits in
        traits.userInterfaceStyle == .dark ? UIColor(white: 1, alpha: 0.08) : UIColor(white: 0, alpha: 0.06)
    }

    static let imageStroke = UIColor { traits in
        traits.userInterfaceStyle == .dark ? UIColor(white: 1, alpha: 0.1) : UIColor(white: 0, alpha: 0.08)
    }

    static let footerInk = UIColor { traits in
        let text = OpenClawIOSBrand.text.resolvedColor(with: traits)
        return text.withAlphaComponent(0.68)
    }

    static let warning = UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 245 / 255, green: 158 / 255, blue: 11 / 255, alpha: 1)
            : UIColor(red: 146 / 255, green: 64 / 255, blue: 14 / 255, alpha: 1)
    }
}

/// The composer's 32 pt send disc in a 44 pt target. Sending and sent show in the disc itself.
final class ShareSendDisc: UIControl {
    enum Phase { case idle, sending, sent }

    var phase: Phase = .idle {
        didSet { self.render() }
    }

    override var isEnabled: Bool {
        didSet { self.render() }
    }

    override var isHighlighted: Bool {
        didSet { self.disc.alpha = self.isHighlighted ? 0.75 : 1 }
    }

    private let disc = UIView()
    private let glyph = UIImageView()
    private var renderedPhase: Phase = .idle
    private let spinner = UIActivityIndicatorView(style: .medium)

    override init(frame: CGRect) {
        super.init(frame: frame)
        self.disc.isUserInteractionEnabled = false
        self.disc.layer.cornerRadius = 16
        self.disc.layer.borderWidth = 1
        self.glyph.contentMode = .center
        self.spinner.color = .white
        self.spinner.hidesWhenStopped = true
        self.spinner.transform = CGAffineTransform(scaleX: 0.8, y: 0.8)
        for view in [self.disc, self.glyph, self.spinner] {
            view.translatesAutoresizingMaskIntoConstraints = false
            view.isUserInteractionEnabled = false
            self.addSubview(view)
        }
        NSLayoutConstraint.activate([
            self.disc.centerXAnchor.constraint(equalTo: self.centerXAnchor),
            self.disc.centerYAnchor.constraint(equalTo: self.centerYAnchor),
            self.disc.widthAnchor.constraint(equalToConstant: 32),
            self.disc.heightAnchor.constraint(equalToConstant: 32),
            self.glyph.centerXAnchor.constraint(equalTo: self.disc.centerXAnchor),
            self.glyph.centerYAnchor.constraint(equalTo: self.disc.centerYAnchor),
            self.spinner.centerXAnchor.constraint(equalTo: self.disc.centerXAnchor),
            self.spinner.centerYAnchor.constraint(equalTo: self.disc.centerYAnchor),
        ])
        self.isAccessibilityElement = true
        self.accessibilityTraits = .button
        self.render()
        self.registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (self: Self, _) in
            self.render()
        }
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    private func render() {
        let active = self.isEnabled || self.phase != .idle
        self.disc.backgroundColor = OpenClawIOSBrand.accent.withAlphaComponent(active ? 1 : 0.4)
        self.disc.layer.borderColor = UIColor.white.withAlphaComponent(active ? 0.18 : 0).cgColor
        let symbol = self.phase == .sent ? "checkmark" : "arrow.up"
        let image = UIImage(
            systemName: symbol,
            withConfiguration: self.phase == .sent
                ? UIImage.SymbolConfiguration(pointSize: 14, weight: .bold)
                : UIImage.SymbolConfiguration(pointSize: 18, weight: .semibold))
        if let image, self.glyph.image != nil, self.renderedPhase != self.phase {
            self.glyph.setSymbolImage(image, contentTransition: .replace.downUp)
        } else {
            self.glyph.image = image
        }
        if self.renderedPhase != self.phase, self.window != nil {
            UIView.transition(with: self.disc, duration: 0.15, options: .transitionCrossDissolve) {}
        }
        self.renderedPhase = self.phase
        self.glyph.tintColor = UIColor.white.withAlphaComponent(active ? 1 : 0.7)
        self.glyph.isHidden = self.phase == .sending
        if self.phase == .sending {
            self.spinner.startAnimating()
        } else {
            self.spinner.stopAnimating()
        }
        self.accessibilityValue = switch self.phase {
        case .idle: nil
        case .sending: NSLocalizedString("Sending", comment: "Share extension send button while sending")
        case .sent: NSLocalizedString("Sent", comment: "Share extension send button after success")
        }
        if self.phase != .idle {
            self.accessibilityTraits.insert(.notEnabled)
        } else if self.isEnabled {
            self.accessibilityTraits.remove(.notEnabled)
        }
    }
}

/// A chip keeps its 32 pt look but takes touches across the row's height.
final class ShareChipButton: UIButton {
    var roundWidth: NSLayoutConstraint?

    override func point(inside point: CGPoint, with event: UIEvent?) -> Bool {
        self.bounds.insetBy(dx: -4, dy: -6).contains(point)
    }
}

/// A text view that can hide its caret while it refuses edits, without closing the keyboard.
final class ShareTextView: UITextView {
    var showsCaret = true {
        didSet {
            guard oldValue != self.showsCaret else { return }
            // Reassigning the selection redraws the caret right away.
            let range = self.selectedTextRange
            self.selectedTextRange = nil
            self.selectedTextRange = range
        }
    }

    override func caretRect(for position: UITextPosition) -> CGRect {
        self.showsCaret ? super.caretRect(for: position) : .zero
    }
}
