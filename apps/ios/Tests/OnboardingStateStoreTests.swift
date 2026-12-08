import Foundation
import OpenClawKit
import Testing
@testable import OpenClaw

@Suite(.serialized) struct OnboardingStateStoreTests {
    @Test @MainActor func `should present when fresh and disconnected`() {
        let testDefaults = self.makeDefaults()
        let defaults = testDefaults.defaults
        defer { self.reset(testDefaults) }

        let appModel = NodeAppModel()
        #expect(OnboardingStateStore.shouldPresentOnLaunch(
            appModel: appModel,
            defaults: defaults,
            hasSavedGatewayConnection: false))
    }

    @Test @MainActor func `does not present when connected`() {
        let testDefaults = self.makeDefaults()
        let defaults = testDefaults.defaults
        defer { self.reset(testDefaults) }

        let appModel = NodeAppModel()
        appModel.apply(.connected(GatewaySessionInfo(serverName: "gateway")), to: .node, route: nil)
        #expect(!OnboardingStateStore.shouldPresentOnLaunch(
            appModel: appModel,
            defaults: defaults,
            hasSavedGatewayConnection: false))
    }

    @Test @MainActor func `does not present for saved gateway before reconnect completes`() {
        let testDefaults = self.makeDefaults()
        let defaults = testDefaults.defaults
        defer { self.reset(testDefaults) }

        let appModel = NodeAppModel()
        #expect(!OnboardingStateStore.shouldPresentOnLaunch(
            appModel: appModel,
            defaults: defaults,
            hasSavedGatewayConnection: true))
    }

    @Test @MainActor func `uses loaded active gateway when registry read is unavailable`() async throws {
        let registry = await GatewayRegistryTestIsolation()
        defer { registry.restore() }
        let testDefaults = self.makeDefaults()
        defer { self.reset(testDefaults) }

        let stableID = "onboarding-saved-gateway"
        try #require(GatewaySettingsStore.upsertGatewayRegistryEntry(.init(
            stableID: stableID, kind: .manual, name: "Saved Gateway", host: "localhost", port: 443,
            useTLS: true, contextPath: nil, lastConnectedAtMs: nil), activate: true))
        let appModel = NodeAppModel()
        defer { appModel.voiceWake.stop() }

        let service = GatewaySettingsStore._testGatewayService
        let account = "gateway-registry"
        let savedRegistry = try #require(GenericPasswordKeychainStore.loadString(service: service, account: account))
        try #require(GenericPasswordKeychainStore.delete(service: service, account: account))
        #expect(GenericPasswordKeychainStore.loadString(service: service, account: account) == nil)
        #expect(GatewaySettingsStore.activeGatewayEntry()?.stableID == stableID)
        #expect(!OnboardingStateStore.shouldPresentOnLaunch(appModel: appModel, defaults: testDefaults.defaults))

        try #require(GenericPasswordKeychainStore.saveString(savedRegistry, service: service, account: account))
        try #require(GatewaySettingsStore.removeGatewayRegistryEntry(stableID: stableID))
        #expect(OnboardingStateStore.shouldPresentOnLaunch(appModel: appModel, defaults: testDefaults.defaults))
    }

    @Test @MainActor func `mark completed persists mode`() {
        let testDefaults = self.makeDefaults()
        let defaults = testDefaults.defaults
        defer { self.reset(testDefaults) }

        let appModel = NodeAppModel()

        OnboardingStateStore.markCompleted(mode: .remoteDomain, defaults: defaults)
        #expect(OnboardingStateStore.lastMode(defaults: defaults) == .remoteDomain)
        #expect(!OnboardingStateStore.shouldPresentOnLaunch(
            appModel: appModel,
            defaults: defaults,
            hasSavedGatewayConnection: false))
    }

    @Test func `first run intro defaults to visible then persists`() {
        let testDefaults = self.makeDefaults()
        let defaults = testDefaults.defaults
        defer { self.reset(testDefaults) }

        #expect(OnboardingStateStore.shouldPresentFirstRunIntro(defaults: defaults))

        OnboardingStateStore.markFirstRunIntroSeen(defaults: defaults)
        #expect(!OnboardingStateStore.shouldPresentFirstRunIntro(defaults: defaults))
    }

    @Test @MainActor func `reset clears completion and intro seen`() {
        let testDefaults = self.makeDefaults()
        let defaults = testDefaults.defaults
        defer { self.reset(testDefaults) }

        OnboardingStateStore.markCompleted(mode: .homeNetwork, defaults: defaults)
        OnboardingStateStore.markFirstRunIntroSeen(defaults: defaults)

        OnboardingStateStore.reset(defaults: defaults)

        let appModel = NodeAppModel()

        #expect(OnboardingStateStore.shouldPresentOnLaunch(
            appModel: appModel,
            defaults: defaults,
            hasSavedGatewayConnection: false))
        #expect(OnboardingStateStore.shouldPresentFirstRunIntro(defaults: defaults))
        #expect(OnboardingStateStore.lastMode(defaults: defaults) == .homeNetwork)
    }

    private struct TestDefaults {
        var suiteName: String
        var defaults: UserDefaults
    }

    private func makeDefaults() -> TestDefaults {
        let suiteName = "OnboardingStateStoreTests.\(UUID().uuidString)"
        return TestDefaults(
            suiteName: suiteName,
            defaults: UserDefaults(suiteName: suiteName) ?? .standard)
    }

    private func reset(_ defaults: TestDefaults) {
        defaults.defaults.removePersistentDomain(forName: defaults.suiteName)
    }
}
