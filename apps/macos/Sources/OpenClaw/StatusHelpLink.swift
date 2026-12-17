import SwiftUI

struct StatusHelpLink: View {
    let title: Text
    let destination: URL

    var body: some View {
        Link(destination: self.destination) {
            self.title.underline().foregroundStyle(Color(nsColor: .linkColor))
        }
        .buttonStyle(.link)
        .environment(\.openURL, AppActivation.shared.openURLAction)
    }
}
