import SwiftUI
import Testing
import UIKit
@testable import OpenClaw

@MainActor
struct LoadOnceTests {
    @Observable
    final class Page {
        var path: [Int] = []
        var context = "one"
        var succeeds = true
        var isLoaded = false
        @ObservationIgnored var loads = 0
        @ObservationIgnored var returns = 0
        @ObservationIgnored var resets = 0
        @ObservationIgnored var details = 0
    }

    struct Screen: View {
        @Bindable var page: Page

        var body: some View {
            NavigationStack(path: self.$page.path) {
                Text(verbatim: "Root")
                    .task { self.page.returns += 1 }
                    .loadOnce(
                        id: self.page.context,
                        isLoaded: { self.page.isLoaded },
                        reset: { self.page.resets += 1 },
                        load: {
                            self.page.loads += 1
                            self.page.isLoaded = self.page.succeeds
                        })
                    .navigationDestination(for: Int.self) {
                        Text(verbatim: "Detail \($0)").onAppear { self.page.details += 1 }
                    }
            }
        }
    }

    @Test func `going back does not repeat a finished load`() async throws {
        let page = Page()
        let window = try self.show(page)
        defer { window.isHidden = true }
        try await self.wait { page.returns == 1 && page.loads == 1 }

        try await self.openDetailAndGoBack(page)
        #expect(page.returns == 2)
        #expect(page.loads == 1)

        page.context = "two"
        try await self.wait { page.loads == 2 }
        #expect(page.resets == 2)
    }

    @Test func `going back retries a failed load until it succeeds another way`() async throws {
        let page = Page()
        page.succeeds = false
        let window = try self.show(page)
        defer { window.isHidden = true }
        try await self.wait { page.loads == 1 }

        try await self.openDetailAndGoBack(page)
        #expect(page.loads == 2)
        #expect(page.resets == 1)

        page.isLoaded = true
        try await self.openDetailAndGoBack(page)
        #expect(page.loads == 2)
    }

    private func show(_ page: Page) throws -> UIWindow {
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = UIHostingController(rootView: Screen(page: page))
        window.makeKeyAndVisible()
        return window
    }

    private func openDetailAndGoBack(_ page: Page) async throws {
        let returns = page.returns
        let details = page.details
        page.path = [1]
        try await self.wait { page.details == details + 1 }
        try await Task.sleep(for: .milliseconds(700))
        page.path = []
        try await self.wait { page.returns == returns + 1 }
        try await Task.sleep(for: .milliseconds(200))
    }

    private func wait(_ condition: () -> Bool) async throws {
        for _ in 0..<200 where !condition() {
            try await Task.sleep(for: .milliseconds(25))
        }
        try #require(condition())
    }
}
