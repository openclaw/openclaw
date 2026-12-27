import SwiftUI

/// A short preview of an opt-in feature, shown as the first row of its Settings screen with the switch
/// right below it. It plays once and rests on `finalTime`, the frame that explains the feature best:
/// when the screen appears, when `replayKey` changes and when it is tapped. While it rests nothing
/// runs, no timeline and no timer, and it stays at rest off screen, in the background, with `autoplay`
/// off, and with Reduce Motion. VoiceOver skips it: the switch and the rows below it already say what
/// it shows.
struct SettingsFeaturePreview<Stage: View>: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase
    /// When the current run started; nil while the preview rests on its final frame.
    @State private var runStart: Date?

    let height: CGFloat
    let duration: TimeInterval
    let finalTime: TimeInterval
    /// Plays on appear and on a replay key change; a tap always plays.
    let autoplay: Bool
    let replayKey: AnyHashable
    @ViewBuilder let stage: (_ time: TimeInterval) -> Stage

    init(
        height: CGFloat = 228,
        duration: TimeInterval,
        finalTime: TimeInterval,
        autoplay: Bool = true,
        replayKey: AnyHashable = 0,
        @ViewBuilder stage: @escaping (_ time: TimeInterval) -> Stage)
    {
        self.height = height
        self.duration = duration
        self.finalTime = finalTime
        self.autoplay = autoplay
        self.replayKey = replayKey
        self.stage = stage
    }

    /// The time the stage draws, `elapsed` seconds into a run (nil at rest).
    static func time(elapsed: TimeInterval?, duration: TimeInterval, finalTime: TimeInterval) -> TimeInterval {
        guard let elapsed, elapsed < duration else { return finalTime }
        return max(0, elapsed)
    }

    var body: some View {
        Group {
            if let runStart {
                TimelineView(.animation(minimumInterval: 1.0 / 60)) { context in
                    self.stage(Self.time(
                        elapsed: context.date.timeIntervalSince(runStart),
                        duration: self.duration,
                        finalTime: self.finalTime))
                }
            } else {
                self.stage(self.finalTime)
            }
        }
        .frame(maxWidth: .infinity)
        .frame(height: self.height)
        .clipped()
        .contentShape(Rectangle())
        .onTapGesture { self.play() }
        .onAppear { if self.autoplay { self.play() } }
        .onDisappear { self.runStart = nil }
        .onScrollVisibilityChange(threshold: 0.2) { visible in
            if !visible { self.runStart = nil }
        }
        .onChange(of: self.scenePhase) { _, phase in
            if phase != .active { self.runStart = nil }
        }
        .onChange(of: self.replayKey) { _, _ in
            if self.autoplay { self.play() } else { self.runStart = nil }
        }
        .onChange(of: self.reduceMotion) { _, reduce in
            if reduce { self.runStart = nil }
        }
        // Ends the run, which takes the timeline out of the view tree.
        .task(id: self.runStart) {
            guard let runStart else { return }
            let remaining = self.duration - Date().timeIntervalSince(runStart)
            try? await Task.sleep(for: .seconds(max(0, remaining)))
            guard !Task.isCancelled, self.runStart == runStart else { return }
            self.runStart = nil
        }
        .accessibilityHidden(true)
    }

    private func play() {
        guard !self.reduceMotion, self.scenePhase == .active else { return }
        self.runStart = Date()
    }
}

/// The close button in a preview's corner: a small glyph in a 44 pt target, like a system tip's.
struct SettingsFeaturePreviewCloseButton: View {
    let action: () -> Void

    var body: some View {
        Button(action: self.action) {
            Image(systemName: "xmark")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(.secondary)
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text("Close"))
        .accessibilityIdentifier("settings-feature-preview-close")
    }
}

extension View {
    /// The preview fills its Settings row edge to edge; the grouped row keeps its own shape and color.
    /// No separator under it: the inset line would start mid-card, because the row has no leading text.
    func settingsFeaturePreviewRow() -> some View {
        self.listRowInsets(EdgeInsets())
            .listRowSeparator(.hidden)
    }
}
