import Foundation
import Testing
@testable import OpenClaw

struct GatewayStoppedServicePublicationTests {
    enum Scenario: CaseIterable, Sendable {
        case stopped, perBuildWithoutStableBun, perBuildWithForeignStableBun, changedStableBun, retargetedCLI
        case loadedGUI, loadedSystem, installedSystemPlist, unreadableForeignPlist, unknownGUI, wrongDomain
    }

    @Test(arguments: Scenario.allCases)
    func `only the captured stopped service may publish its Bun`(_ scenario: Scenario) async throws {
        let home = try makeTempDirForTests().resolvingSymlinksInPath()
        defer { try? FileManager.default.removeItem(at: home) }
        let profile = AppProfile(environment: ["OPENCLAW_PROFILE": "publication-fixture"])
        let builds = profile.stateDirectoryURL(homeDirectory: home).appendingPathComponent("runtime")
        let old = BundledRuntime(root: builds.appendingPathComponent("old"))
        let new = BundledRuntime(root: builds.appendingPathComponent("new"))
        let cli = old.packageRoot.appendingPathComponent("openclaw.mjs")
        let plists = home.appendingPathComponent("system-plists")
        let label = profile.gatewayLaunchAgentLabel
        let perBuild = scenario == .perBuildWithoutStableBun || scenario == .perBuildWithForeignStableBun
        let oldBytes = Data("old bun".utf8), newBytes = Data("new bun".utf8), foreign = Data("foreign bun".utf8)
        for directory in [
            old.bun.deletingLastPathComponent(),
            new.bun.deletingLastPathComponent(),
            old.packageRoot,
            old.serviceBun.deletingLastPathComponent(),
            plists,
        ] {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        }
        try oldBytes.write(to: old.bun)
        try newBytes.write(to: new.bun)
        try Data().write(to: cli)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: old.bun.path)
        if scenario != .perBuildWithoutStableBun {
            try FileManager.default.copyItem(at: old.bun, to: old.serviceBun)
            if perBuild { try foreign.write(to: old.serviceBun) }
        }
        let prefix = [(perBuild ? old.bun : old.serviceBun).path, cli.path]
        let previous = GatewayLaunchAgentManager.InstalledServiceCLI(
            prefix: prefix, sqliteLibrary: nil, launchAgentLabel: label, sourcePrefix: prefix)
        let prepared = try await new.prepareServiceBun()
        defer { prepared.discard() }
        if scenario == .installedSystemPlist {
            try PropertyListSerialization.data(fromPropertyList: ["Label": label], format: .binary, options: 0)
                .write(to: plists.appendingPathComponent("other-name.plist"))
        }
        if scenario == .unreadableForeignPlist {
            let foreignPlist = plists.appendingPathComponent("third-party.plist")
            try PropertyListSerialization.data(fromPropertyList: ["Label": "third.party"], format: .binary, options: 0)
                .write(to: foreignPlist)
            try FileManager.default.setAttributes([.posixPermissions: 0], ofItemAtPath: foreignPlist.path)
            try #require(!FileManager.default.isReadableFile(atPath: foreignPlist.path))
        }
        let probe: @Sendable (String) async throws -> Void = { selected in
            #expect(selected == label)
            try await GatewayLaunchAgentManager.requireStoppedServiceAbsent(
                label: selected, uid: 501, systemPlists: plists)
            { target in
                let gui = target == "gui/501/\(label)"
                #expect(gui || target == "system/\(label)")
                if gui, scenario == .changedStableBun {
                    let file = try FileHandle(forWritingTo: old.serviceBun)
                    defer { try? file.close() }
                    try file.write(contentsOf: foreign)
                }
                if gui, scenario == .retargetedCLI {
                    let moved = cli.appendingPathExtension("other")
                    try FileManager.default.moveItem(at: cli, to: moved)
                    try FileManager.default.createSymbolicLink(at: cli, withDestinationURL: moved)
                }
                let domain = gui && scenario != .wrongDomain ? "user gui: 501" : "system"
                let detail = Data("Could not find service \"\(label)\" in domain for \(domain)\n".utf8)
                let loaded = gui ? scenario == .loadedGUI : scenario == .loadedSystem
                return BoundedProcessResult(
                    output: Data(),
                    terminationStatus: loaded ? 0 : 113,
                    errorOutput: gui && scenario == .unknownGUI ? Data("No such domain".utf8) : detail)
            }
        }
        func publish() async throws {
            let finish = try await GatewayLaunchAgentManager.publishStoppedServiceBun(
                prepared,
                replacing: previous,
                home: home,
                profile: profile,
                checkCurrent: nil,
                beforeSpawn: nil,
                requireAbsent: probe)
            finish(true)
        }
        if [.stopped, .perBuildWithoutStableBun, .unreadableForeignPlist].contains(scenario) {
            try await publish()
            #expect(try Data(contentsOf: old.serviceBun) == newBytes)
        } else {
            await #expect(throws: GatewayHostingError.self) { try await publish() }
            #expect(try BundledRuntime.PreparedServiceBun.Identity.read(old.serviceBun) == prepared.previous)
            let hasForeignBun = scenario == .changedStableBun || scenario == .perBuildWithForeignStableBun
            #expect(try Data(contentsOf: old.serviceBun) == (hasForeignBun ? foreign : oldBytes))
        }
    }
}
