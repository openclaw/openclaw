import Foundation
import Testing
@testable import OpenClawNativeState

struct OpenClawIDNodeStateMigrationTests {
    @Test func `version one preserves enrollments and recovers only an attributable binding key`() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let url = directory.appendingPathComponent("trust.sqlite")
        do {
            let old = try OpenClawNativeStateSQLite(databaseURL: url)
            // Exact previous schema: the migration must accept this independently retained contract.
            try old.execute("""
            CREATE TABLE openclaw_id_node_targets (
              hostname TEXT NOT NULL PRIMARY KEY,
              claw_id TEXT NOT NULL,
              root_fingerprint TEXT NOT NULL,
              binding_sequence INTEGER NOT NULL,
              snapshot_sequence INTEGER NOT NULL,
              snapshot_issued_at INTEGER NOT NULL,
              snapshot_binding_sequence INTEGER NOT NULL,
              snapshot_gateway_key TEXT,
              CHECK (binding_sequence >= 1 AND snapshot_sequence >= 0 AND snapshot_issued_at >= 0
                AND snapshot_binding_sequence >= 1)
            ) STRICT;
            CREATE TABLE openclaw_id_node_enrollments (
              hostname TEXT NOT NULL,
              enrollment_id TEXT NOT NULL,
              discovery_origin TEXT NOT NULL,
              relay_url TEXT NOT NULL,
              server_key TEXT NOT NULL,
              peer_key TEXT NOT NULL,
              evidence_json TEXT NOT NULL,
              PRIMARY KEY (hostname, enrollment_id)
            ) STRICT;
            INSERT INTO openclaw_id_node_targets VALUES ('current.example', 'claw', 'old-root', 2, 7, 100, 2, 'current-key');
            INSERT INTO openclaw_id_node_targets VALUES ('ahead.example', 'claw', 'old-root', 3, 7, 100, 2, 'old-key');
            INSERT INTO openclaw_id_node_enrollments VALUES ('current.example', 'id', 'https://discovery.example',
              'https://relay.example', 'server', 'peer', '{}');
            PRAGMA user_version = 1;
            """)
        }
        let upgraded = try OpenClawIDNodeStateSchema.open(databaseURL: url)
        #expect(try upgraded.scalarInt64("PRAGMA user_version") == 2)
        #expect(try upgraded
            .scalarText(
                "SELECT binding_gateway_key FROM openclaw_id_node_targets WHERE hostname = 'current.example'") ==
            "current-key")
        #expect(try upgraded
            .scalarInt64(
                "SELECT binding_gateway_key IS NULL FROM openclaw_id_node_targets WHERE hostname = 'ahead.example'") ==
            1)
        #expect(try upgraded
            .scalarInt64("SELECT count(*) FROM openclaw_id_node_enrollments WHERE enrollment_id = 'id'") == 1)
        #expect(try upgraded
            .scalarText("SELECT root_fingerprint FROM openclaw_id_node_targets WHERE hostname = 'current.example'") ==
            "old-root")
        _ = try OpenClawIDNodeStateSchema.open(databaseURL: url)
    }
}
