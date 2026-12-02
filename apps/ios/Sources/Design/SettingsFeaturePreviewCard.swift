import SwiftUI

/// A looping preview of an opt-in feature, shown as the first row of its Settings screen with the
/// switch right below it. The stage draws one frame for a time in the loop; this view owns the clock.
/// With Reduce Motion the clock stops and the stage draws `stillTime`, the frame that explains the
/// feature best. Restarting the loop (for example when the chosen option changes) goes through `restartKey`.
struct SettingsFeaturePreview<Stage: View>: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var startDate = Date()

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
                TimelineView(.animation) { context in
                    self.stage(max(0, context.date.timeIntervalSince(self.startDate)))
                }
            }
        }
        .frame(maxWidth: .infinity)
        .frame(height: self.height)
        .clipped()
        .onChange(of: self.restartKey) { _, _ in self.startDate = Date() }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(self.accessibilityLabel)
        .accessibilityAddTraits(.isImage)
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
