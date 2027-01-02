import OpenClawKit
import SwiftUI

extension OpenClawBrand {
    /// Grouped rows on a page. Light keeps the system's white row. Dark lifts it to the raised surface,
    /// because the system's dark row is the same tone as the chat background and would disappear on it.
    static var pageRow: Color {
        let raised = OpenClawIOSBrand.raisedSurface
        return Color(uiColor: UIColor { traits in
            traits.userInterfaceStyle == .dark
                ? raised.resolvedColor(with: traits)
                : UIColor.secondarySystemGroupedBackground.resolvedColor(with: traits)
        })
    }
}

/// The grouped list of a page opened from the sidebar: the chat's background behind rows that keep
/// their contrast on it. Use it instead of an inset grouped `List`, which starts on the system's
/// black (dark) or gray (light) grouped background.
struct OpenClawPageList<Content: View>: View {
    @ViewBuilder var content: Content

    var body: some View {
        List {
            // A row that sets its own background (a clear tip or progress row) keeps it: the nearer modifier wins.
            self.content.listRowBackground(OpenClawBrand.pageRow)
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(OpenClawProBackground())
    }
}
