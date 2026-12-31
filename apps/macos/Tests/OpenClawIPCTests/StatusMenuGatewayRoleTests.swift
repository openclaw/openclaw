import AppKit
import Testing
@testable import OpenClaw

@Suite(.serialized)
@MainActor
struct StatusMenuGatewayRoleTests {
    private struct Row {
        let id: String
        let target: String?
        let title: String
    }

    private func rows(_ gateways: [DashboardGatewayMenuItem]) -> [Row] {
        let menu = NSMenu()
        let renderer = StatusMenuRenderer(menu: menu)
        renderer.reconcile(StatusMenuDescriptor.build(from: StatusMenuDescriptor.Snapshot(gateways: gateways)))
        return menu.items.compactMap { item in
            guard let id = item.representedObject as? String, id.hasPrefix("gateway."), id != "gateway.header"
            else { return nil }
            return Row(id: id, target: item.identifier?.rawValue, title: item.title)
        }
    }

    private func item(
        _ target: DashboardGatewayTarget,
        _ name: String,
        isPrimary: Bool = false,
        canPromote: Bool = false) -> DashboardGatewayMenuItem
    {
        DashboardGatewayMenuItem(
            target: target,
            name: name,
            health: .unknown,
            isPrimary: isPrimary,
            canPromote: canPromote,
            shortcutNumber: nil)
    }

    private func summary(_ rows: [Row]) -> [String] {
        rows.map { "\($0.id) -> \($0.target ?? "nil") = \($0.title)" }
    }

    @Test func `primary and open saved dashboard with the same name show their roles`() {
        let rows = self.rows([
            self.item(.primary, "A", isPrimary: true),
            self.item(.profile("b"), "B", canPromote: true),
            self.item(.profile("a"), "A", canPromote: true),
        ])
        #expect(self.summary(rows) == [
            "gateway.primary -> primary = A · " + String(localized: "Primary"),
            "gateway.profile:b -> profile:b = B · " + String(localized: "Saved"),
            "gateway.profile:b.alternate -> profile:b = " + String(format: String(localized: "Set %@ as Primary…"), "B"),
            "gateway.profile:a -> profile:a = A · " + String(localized: "Saved"),
            "gateway.profile:a.alternate -> profile:a = " + String(format: String(localized: "Set %@ as Primary…"), "A"),
        ])
    }

    @Test func `primary shown by hostname is labeled apart from the saved dashboard`() {
        let rows = self.rows([
            self.item(.primary, "studio.example:443", isPrimary: true),
            self.item(.profile("b"), "B", canPromote: true),
            self.item(.profile("a"), "A", canPromote: true),
        ]).filter { !$0.id.hasSuffix(".alternate") }
        #expect(self.summary(rows) == [
            "gateway.primary -> primary = studio.example:443 · " + String(localized: "Primary"),
            "gateway.profile:b -> profile:b = B · " + String(localized: "Saved"),
            "gateway.profile:a -> profile:a = A · " + String(localized: "Saved"),
        ])
    }

    @Test func `closing the saved dashboard keeps each remaining row on its own target`() throws {
        let url = try #require(URL(string: "wss://a.example/control"))
        let a = MacGatewayCatalogProfile(
            profile: MacGatewayProfile(id: "a", name: "A", url: url),
            canPromote: true)
        let b = try MacGatewayCatalogProfile(
            profile: MacGatewayProfile(id: "b", name: "B", url: #require(URL(string: "wss://b.example"))),
            canPromote: true)
        func titles(retained: Set<String>) -> [String] {
            let entries = DashboardGatewayCatalog.entries(
                mode: .remote,
                primaryRemoteURL: url,
                resolvedRemoteURL: nil,
                resolvedRemoteHostLabel: "a.example:443",
                profiles: [a, b],
                primaryHealth: .ok,
                retainedProfileIDs: retained)
            return self.summary(self.rows(DashboardGatewayMenuModel.items(from: entries))
                .filter { !$0.id.hasSuffix(".alternate") })
        }
        #expect(titles(retained: ["a"]) == [
            "gateway.primary -> primary = A · " + String(localized: "Primary"),
            "gateway.profile:a -> profile:a = A · " + String(localized: "Saved"),
            "gateway.profile:b -> profile:b = B · " + String(localized: "Saved"),
        ])
        #expect(titles(retained: []) == [
            "gateway.primary -> primary = A · " + String(localized: "Primary"),
            "gateway.profile:b -> profile:b = B · " + String(localized: "Saved"),
        ])
    }

    @Test func `long saved gateway names keep the distinction they had without role labels`() throws {
        let saved = String(localized: "Saved")
        var first = ""
        var second = ""
        search: for count in 4...100 {
            for position in 0...count {
                let left = String(repeating: "m", count: position)
                let right = String(repeating: "m", count: count - position)
                let a = left + "1" + right
                let b = left + "2" + right
                let labeledA = a + " · " + saved
                if StatusMenuMetrics.fittedTitle(a) != a || StatusMenuMetrics.fittedTitle(b) != b {
                    break search
                }
                let fittedA = StatusMenuMetrics.fittedTitle(labeledA)
                if fittedA != labeledA, fittedA == StatusMenuMetrics.fittedTitle(b + " · " + saved) {
                    first = a
                    second = b
                    break search
                }
            }
        }
        try #require(!first.isEmpty, "expected two names that collide only after adding the role")

        let menu = NSMenu()
        let renderer = StatusMenuRenderer(menu: menu)
        let gateways = [
            self.item(.primary, "Primary server", isPrimary: true),
            self.item(.profile("a"), first),
            self.item(.profile("b"), second),
        ]
        renderer.reconcile(StatusMenuDescriptor.build(from: StatusMenuDescriptor.Snapshot(gateways: gateways)))
        let a = try #require(menu.items.first { $0.representedObject as? String == "gateway.profile:a" })
        let b = try #require(menu.items.first { $0.representedObject as? String == "gateway.profile:b" })
        let primary = try #require(menu.items.first { $0.representedObject as? String == "gateway.primary" })
        #expect(a.title == first)
        #expect(b.title == second)
        #expect(a.title != b.title)
        #expect(a.subtitle == saved)
        #expect(b.subtitle == saved)
        #expect(a.identifier?.rawValue == "profile:a")
        #expect(b.identifier?.rawValue == "profile:b")
        #expect(primary.title == "Primary server · " + String(localized: "Primary"))
        #expect(primary.subtitle == nil)

        renderer.reconcile(StatusMenuDescriptor.build(from: StatusMenuDescriptor.Snapshot(gateways: [
            self.item(.primary, "Primary server", isPrimary: true),
            self.item(.profile("a"), "Short"),
            self.item(.profile("b"), second),
        ])))
        let renamed = try #require(menu.items.first { $0.representedObject as? String == "gateway.profile:a" })
        #expect(renamed.title == "Short · " + saved)
        #expect(renamed.subtitle == nil)
    }
}
