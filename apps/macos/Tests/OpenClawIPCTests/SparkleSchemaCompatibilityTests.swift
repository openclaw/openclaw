import Foundation
import Testing
@testable import OpenClaw

#if canImport(Sparkle)
@Suite(.serialized)
@MainActor
struct SparkleSchemaCompatibilityTests {
    private let installed = OpenClawSchemaVersions(state: 42, agent: 48)

    private func item(state: Any?, agent: Any?) -> [AnyHashable: Any] {
        var properties: [AnyHashable: Any] = ["sparkle:shortVersionString": "2026.12.11"]
        properties[SparkleSchemaCompatibility.stateElement] = state
        properties[SparkleSchemaCompatibility.agentElement] = agent
        return properties
    }

    private func updater(installed: OpenClawSchemaVersions?) -> SparkleUpdaterController {
        SparkleUpdaterController(savedAutoUpdate: false, installedSchemaVersions: installed, onStart: {})
    }

    @Test func `Sparkle consults the app before showing a selected release`() {
        let selector = NSSelectorFromString("updater:shouldProceedWithUpdate:updateCheck:error:")

        #expect(SparkleUpdaterController(savedAutoUpdate: false).responds(to: selector))
    }

    @Test func `Sparkle refuses a release that cannot open this runtime's agent databases`() {
        let updater = self.updater(installed: self.installed)

        #expect {
            try updater.admitUpdate(version: "2026.12.11", properties: self.item(state: "42", agent: "47"))
        } throws: { error in
            let refusal = error as? SparkleSchemaCompatibility.Refusal
            return refusal == SparkleSchemaCompatibility.Refusal(
                version: "2026.12.11",
                installed: self.installed,
                candidate: OpenClawSchemaVersions(state: 42, agent: 47))
                && refusal?.errorDescription?.contains("agent schema 47") == true
                && refusal?.errorDescription?.contains("agent schema 48") == true
        }
    }

    @Test func `Sparkle refuses a release with an older state schema`() {
        #expect(throws: SparkleSchemaCompatibility.Refusal.self) {
            try self.updater(installed: self.installed)
                .admitUpdate(version: "2026.12.11", properties: self.item(state: "41", agent: "49"))
        }
    }

    @Test(arguments: [
        (nil, nil),
        ("42", nil),
        (nil, "48"),
        ("forty-two", "48"),
        ("42", "-1"),
        ("42", "48.5"),
    ] as [(String?, String?)])
    func `Sparkle refuses a release without valid schema metadata`(state: String?, agent: String?) {
        #expect {
            try self.updater(installed: self.installed)
                .admitUpdate(version: "2026.12.13", properties: self.item(state: state, agent: agent))
        } throws: { error in
            (error as? SparkleSchemaCompatibility.Refusal)?.candidate == nil
        }
    }

    @Test(arguments: [("42", "48"), (" 43\n", "48"), ("42", "49")] as [(String, String)])
    func `Sparkle proceeds with a release that supports this runtime's schemas`(state: String, agent: String) throws {
        try self.updater(installed: self.installed)
            .admitUpdate(version: "2026.12.13", properties: self.item(state: state, agent: agent))
    }

    @Test func `Sparkle keeps its default selection when the app has no bundled runtime`() throws {
        try self.updater(installed: nil)
            .admitUpdate(version: "2026.12.13", properties: self.item(state: nil, agent: nil))
    }

    @Test func `Bundled runtime schemas come from the packaged OpenClaw manifest`() throws {
        let app = FileManager.default.temporaryDirectory
            .appendingPathComponent("openclaw-sparkle-schema-\(UUID().uuidString)/OpenClaw.app")
        defer { try? FileManager.default.removeItem(at: app.deletingLastPathComponent()) }
        let package = app.appendingPathComponent("Contents/Resources/runtime/lib/node_modules/openclaw")
        try FileManager.default.createDirectory(at: package, withIntermediateDirectories: true)
        #expect(OpenClawSchemaVersions.bundledRuntime(appBundleURL: app) == nil)

        try Data(#"{"name":"openclaw","openclaw":{"schemaVersions":{"state":42,"agent":48}}}"#.utf8)
            .write(to: package.appendingPathComponent("package.json"))
        #expect(OpenClawSchemaVersions.bundledRuntime(appBundleURL: app) == self.installed)

        try Data(#"{"name":"openclaw","openclaw":{"schemaVersions":{"state":true,"agent":48}}}"#.utf8)
            .write(to: package.appendingPathComponent("package.json"))
        #expect(OpenClawSchemaVersions.bundledRuntime(appBundleURL: app) == nil)
    }
}
#endif
