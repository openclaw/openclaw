import { expect, it, vi } from "vitest";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { acquireTestPortBlock } from "../test-utils/port-claims.js";
import type { GatewayServer } from "./server-public.js";
import { createStartupTestState, gatewayStartupOptions } from "./server-startup.test-support.js";
import * as workers from "./server-worker-environment-startup.js";
import { startClaimedGateway } from "./test-helpers.listener.js";

await import("./server-start.js");

it(
  "moves only old chats with a machine before the Gateway loads them, and local chats when they move",
  { timeout: 90_000 },
  async () => {
    await using state = await createStartupTestState("old-chat-migration", {
      OPENCLAW_TEST_MINIMAL_GATEWAY: "0",
    });
    await state.writeConfig({
      gateway: { mode: "local", auth: { mode: "token", token: "old-chat-test-token" } },
      plugins: { enabled: false },
      cron: { enabled: false, triggers: { enabled: false } },
      discovery: { mdns: { mode: "off" } },
      logging: { file: state.path("gateway.log") },
    });
    const { db } = openOpenClawStateDatabase({ env: state.env });
    db.exec(`
      INSERT INTO worker_environments (
        environment_id, provider_id, profile_id, profile_snapshot_json, provision_operation_id,
        state, created_at_ms, updated_at_ms, state_changed_at_ms
      ) VALUES ('env-old', 'device', 'laptop',
        '{"provider":"device","settings":{},"executionMode":"worker-turn"}', 'op-old',
        'failed', 1, 2, 3),
        ('env-live', 'device', 'laptop',
        '{"provider":"device","settings":{},"executionMode":"worker-turn"}', 'op-live',
        'failed', 1, 2, 3),
        ('env-unused', 'device', 'laptop',
        '{"provider":"device","settings":{},"executionMode":"worker-turn"}', 'op-unused',
        'failed', 1, 2, 3);
      INSERT INTO worker_session_placements (
        session_id, agent_id, session_key, execution_mode, state, environment_id,
        transition_generation, active_owner_epoch, workspace_base_manifest_ref,
        remote_workspace_dir, worker_bundle_hash, recovery_error, created_at_ms, updated_at_ms,
        state_changed_at_ms, terminal_at_ms
      ) VALUES
        ('active', 'main', 'agent:main:active', 'worker-turn', 'active', 'env-live',
          4, 3, 'manifest-1', '/remote/workspace', 'bundle-1', NULL, 1, 2, 3, NULL),
        ('reclaimed', 'main', 'agent:main:reclaimed', 'worker-turn', 'reclaimed', 'env-old',
          4, 3, 'manifest-1', '/remote/workspace', 'bundle-1', NULL, 1, 2, 3, 5),
        ('failed', 'main', 'agent:main:failed', NULL, 'failed', 'env-gone',
          4, 3, NULL, NULL, NULL, 'worker lost', 1, 2, 3, 5),
        ('local', 'main', 'agent:main:local', NULL, 'local', NULL,
          0, NULL, NULL, NULL, NULL, NULL, 1, 2, 3, NULL),
        ('local-old', 'main', 'agent:main:local-old', 'worker-turn', 'local', NULL,
          2, NULL, NULL, NULL, NULL, NULL, 1, 2, 3, NULL);
    `);
    await closeOpenClawStateDatabaseAsync();

    const load = workers.loadGatewayWorkerEnvironmentStartupState;
    const modes = () => {
      const { db: current } = openOpenClawStateDatabase({ env: state.env });
      return Object.fromEntries(
        current
          .prepare(
            `SELECT session_id AS id, execution_mode AS mode FROM worker_session_placements
             UNION ALL
             SELECT environment_id, json_extract(profile_snapshot_json, '$.executionMode')
             FROM worker_environments`,
          )
          .all()
          .map((entry) => [entry.id, entry.mode]),
      );
    };
    const loaded: Array<Awaited<ReturnType<typeof load>>> = [];
    const atLoad: unknown[] = [];
    using _ = vi
      .spyOn(workers, "loadGatewayWorkerEnvironmentStartupState")
      .mockImplementation(async () => {
        atLoad.push(modes());
        const startup = await load();
        loaded.push(startup);
        return startup;
      });
    const claim = await acquireTestPortBlock({ offsets: [0, 1, 2, 3, 4] });
    const { startGatewayServer } = await import("./server.js");
    let server: GatewayServer | undefined;
    try {
      server = await startClaimedGateway(claim, () =>
        startGatewayServer(claim.port, gatewayStartupOptions("old-chat-test-token")),
      );
      expect(atLoad).toEqual([
        {
          active: "remote-exec",
          reclaimed: "worker-turn",
          failed: null,
          local: null,
          "local-old": "worker-turn",
          "env-live": "remote-exec",
          "env-old": "worker-turn",
          "env-unused": "worker-turn",
        },
      ]);
      const { placementStore } = loaded[0]!;
      await placementStore.startDispatch({
        sessionId: "local",
        sessionKey: "agent:main:local",
        agentId: "main",
        executionMode: "remote-exec",
      });
      await placementStore.fail({
        sessionId: "local-old",
        expectedGeneration: 2,
        recoveryError: "move authority expired",
      });
      expect(modes()).toMatchObject({ local: "remote-exec" });
      expect(placementStore.get("local-old")).toMatchObject({
        state: "failed",
        executionMode: "remote-exec",
      });
    } finally {
      await server?.close();
    }
  },
);
