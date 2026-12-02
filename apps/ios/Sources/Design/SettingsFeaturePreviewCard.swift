import SwiftUI

/// A looping preview of an opt-in feature, shown as the first row of its Settings screen with the
/// switch right below it. The stage draws one frame for a time in the loop; this view owns the clock.
/// With Reduce Motion the clock stops and the stage draws `stillTime`, the frame that explains the
/// feature best. Restarting the loop (for example when the chosen option changes) goes through `restartKey`.
/// The clock also stops while the card is scrolled away, the screen is covered or the app is in the
/// background, and the loop starts over when the card comes back.
struct SettingsFeaturePreview<Stage: View>: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase
    @State private var startDate = Date()
    @State private var isOnScreen = false
    @State private var pausedTime: TimeInterval = 0

    let height: CGFloat
    let stillTime: TimeInterval
    let restartKey: AnyHashable
    let accessibilityLabel: Text
    @ViewBuilder let stage: (_ time: TimeInterval) -> Stage

    init(
        height: CGFloat = 228,
        stillTime: TimeInterval,
        restartKey: AnyHashable = 0,
        accessibilityLabel: Text,
        @ViewBuilder stage: @escaping (_ time: TimeInterval) -> Stage)
    {
        self.height = height
        self.stillTime = stillTime
        self.restartKey = restartKey
        self.accessibilityLabel = accessibilityLabel
        self.stage = stage
    }

    var body: some View {
        Group {
            if self.reduceMotion {
                self.stage(self.stillTime)
            } else {
                TimelineView(.animation(minimumInterval: nil, paused: !self.isRunning)) { context in
                    self
                        .stage(self.isRunning ? max(0, context.date.timeIntervalSince(self.startDate)) : self
                            .pausedTime)
                }
            }
        }
        .frame(maxWidth: .infinity)
        .frame(height: self.height)
        .clipped()
        .onScrollVisibilityChange(threshold: 0.2) { visible in self.isOnScreen = visible }
        .onAppear { self.isOnScreen = true }
        .onDisappear { self.isOnScreen = false }
        .onChange(of: self.isRunning) { _, running in
            if running {
                self.startDate = Date()
            } else {
                self.pausedTime = 0
            }
        }
        .onChange(of: self.restartKey) { _, _ in self.startDate = Date() }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(self.accessibilityLabel)
        .accessibilityAddTraits(.isImage)
    }

    private var isRunning: Bool {
        self.isOnScreen && self.scenePhase == .active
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
