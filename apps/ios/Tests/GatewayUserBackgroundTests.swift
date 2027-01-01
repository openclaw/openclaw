import Foundation
import Testing
@testable import OpenClaw
@testable import OpenClawKit

struct GatewayUserBackgroundTests {
    private func snapshotJSON(_ payload: [String: Any]) -> Data {
        (try? JSONSerialization.data(withJSONObject: payload)) ?? Data()
    }

    @Test func `custom snapshot decodes the preference and ignores inline bytes`() {
        let data = self.snapshotJSON([
            "status": "ok",
            "asset": ["assetId": "asset-1", "width": 1280, "height": 720, "mime": "image/jpeg", "byteLength": 4],
            "preference": [
                "source": ["kind": "custom", "assetId": "asset-1"],
                "presentation": "full-bleed",
                "showOnNewSession": true,
                "showInSessions": false,
                "visibility": 0.7,
            ],
            // Bytes ride the private image mount, never the snapshot; an inline
            // copy on the wire is ignored rather than decoded.
            "imageBase64": Data([1, 2, 3, 4]).base64EncodedString(),
        ])
        let snapshot = GatewayUserBackground.decodeSnapshot(data)
        let preference = snapshot?.preference
        #expect(preference?.source == .custom(assetId: "asset-1"))
        #expect(preference?.presentation == .fullBleed)
        #expect(preference?.showOnNewSession == true)
        #expect(preference?.showInSessions == false)
        #expect(preference?.visibility == 0.7)
    }

    @Test func `diagnostic summary names the source kind and never the asset id`() {
        let custom = GatewayUserBackground.Snapshot(preference: .init(
            source: .custom(assetId: "private-asset-7f3a"),
            presentation: .faded,
            showOnNewSession: true,
            showInSessions: false,
            visibility: 1))
        #expect(!custom.diagnosticSummary.contains("private-asset-7f3a"))
        #expect(custom.diagnosticSummary == "source=custom presentation=faded newSession=true sessions=false")

        let none = GatewayUserBackground.Snapshot(preference: .init(
            source: .none, presentation: nil, showOnNewSession: true, showInSessions: true, visibility: 0.5))
        #expect(none.diagnosticSummary == "source=none presentation=default newSession=true sessions=true")

        let theme = GatewayUserBackground.Snapshot(preference: .init(
            source: .theme, presentation: .fullBleed, showOnNewSession: false, showInSessions: true, visibility: 0.5))
        #expect(theme.diagnosticSummary == "source=theme presentation=fullBleed newSession=false sessions=true")

        #expect(GatewayUserBackground.Snapshot(preference: nil).diagnosticSummary == "source=unreadable")
    }

    @Test func `non-ok and malformed payloads decode to nil`() {
        #expect(GatewayUserBackground.decodeSnapshot(self.snapshotJSON(["status": "no_durable_identity"])) == nil)
        #expect(GatewayUserBackground.decodeSnapshot(self.snapshotJSON(["status": "conflict"])) == nil)
        #expect(GatewayUserBackground.decodeSnapshot(Data("not json".utf8)) == nil)
        // A snapshot without a readable preference still decodes; hosts treat it as no artwork.
        #expect(GatewayUserBackground.decodeSnapshot(self.snapshotJSON(["status": "ok"]))?.preference == nil)
    }

    @Test func `malformed custom source rejects the whole preference`() {
        let data = self.snapshotJSON([
            "status": "ok",
            "preference": [
                "source": ["kind": "custom", "assetId": "bad asset id!"],
                "showOnNewSession": true,
                "showInSessions": true,
                "visibility": 1,
            ],
        ])
        #expect(GatewayUserBackground.decodeSnapshot(data)?.preference == nil)
    }

    @Test func `presentation defaults and clamps stay in range`() {
        let base: [String: Any] = [
            "source": ["kind": "none"],
            "showOnNewSession": true,
            "showInSessions": true,
        ]
        let absent = GatewayUserBackground.decodePreference(base)
        #expect(absent?.presentation == nil)
        #expect(absent?.visibility == 0.5)
        let over = GatewayUserBackground.decodePreference(
            base.merging(["visibility": 5, "presentation": "unknown"], uniquingKeysWith: { _, new in new }))
        #expect(over?.presentation == nil)
        #expect(over?.visibility == 1)
        let under = GatewayUserBackground.decodePreference(
            base.merging(["visibility": -2], uniquingKeysWith: { _, new in new }))
        #expect(under?.visibility == 0)
    }

    @Test func `placement toggles separate drafts from existing sessions`() throws {
        func preference(showOnNewSession: Bool, showInSessions: Bool) throws -> GatewayUserBackground.Preference {
            try #require(GatewayUserBackground.decodePreference([
                "source": ["kind": "custom", "assetId": "asset-1"],
                "showOnNewSession": showOnNewSession,
                "showInSessions": showInSessions,
                "visibility": 1,
            ]))
        }
        #expect(try preference(showOnNewSession: true, showInSessions: false).showsOnSurface(isNewSession: true))
        #expect(!(try preference(showOnNewSession: true, showInSessions: false).showsOnSurface(isNewSession: false)))
        #expect(!(try preference(showOnNewSession: false, showInSessions: true).showsOnSurface(isNewSession: true)))
        #expect(try preference(showOnNewSession: false, showInSessions: true).showsOnSurface(isNewSession: false))
    }

    @Test func `asset id validation matches the protocol pattern`() {
        #expect(GatewayUserBackground.isValidAssetId("asset-1_2"))
        #expect(!GatewayUserBackground.isValidAssetId(""))
        #expect(!GatewayUserBackground.isValidAssetId(String(repeating: "a", count: 129)))
        #expect(!GatewayUserBackground.isValidAssetId("bad/slash"))
        #expect(!GatewayUserBackground.isValidAssetId("quote\"injected"))
    }
}
