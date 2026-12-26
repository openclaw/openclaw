import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import "../flows/doctor-health.test-support.js";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { seedClaim } from "../config/sessions/legacy-main-session-migration.test-support.js";
import { writeOpenClawConfig } from "../config/test-helpers.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { runDoctorHealthFlow } from "../flows/doctor-health.js";
import { writeConfigMachineState } from "../state/config-machine-state-write.js";
import { listOpenClawRegisteredAgentDatabases } from "../state/openclaw-agent-db-registry-listing.js";
import {
  registerOpenClawAgentDatabase,
  unregisterOpenClawAgentDatabase,
} from "../state/openclaw-agent-db-registry.js";
import { closeOpenClawAgentDatabasesAsync } from "../state/openclaw-agent-db.js";
import { createOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-db-async-lifecycle.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import { withEnvAsync } from "../test-utils/env.js";
import { cleanupSessionStateForTest } from "../test-utils/session-state-cleanup.js";
import * as configFlow from "./doctor-config-flow.js";
import { withDoctorConfigPreflightHome } from "./doctor-config-preflight.test-support.js";
import {
  checkFormerAgentDatabasesPending,
  setAsideFormerAgentDatabases,
} from "./doctor-former-agent-database.js";

const { mocks } = await import("../flows/doctor-health.test-support.js");

beforeEach(async () => {
  mocks.packageRoot.mockReturnValue(undefined);
  mocks.runContributions.mockReset().mockResolvedValue(undefined);
  const actual =
    await vi.importActual<typeof import("./doctor-config-flow.js")>("./doctor-config-flow.js");
  vi.spyOn(configFlow, "loadAndMaybeMigrateDoctorConfig").mockImplementation(
    actual.loadAndMaybeMigrateDoctorConfig,
  );
});

afterEach(async () => {
  await cleanupSessionStateForTest();
  vi.restoreAllMocks();
});

async function repair() {
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
  const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
  await runDoctorHealthFlow(runtime, { repair: true, nonInteractive: true });
  expect(runtime.error.mock.calls.flat().join("\n")).toBe("");
  expect(runtime.exit).not.toHaveBeenCalled();
}

const databaseAt = (stateDir: string, directory: string) =>
  path.join(stateDir, "agents", directory, "agent", "openclaw-agent.sqlite");

async function withFormerStore(
  run: (fixture: { stateDir: string; current: string; former: string }) => Promise<void>,
) {
  await withDoctorConfigPreflightHome(async (home) => {
    fs.writeFileSync(path.join(home, "package.json"), '{"name":"openclaw"}');
    mocks.packageRoot.mockReturnValue(home);
    const stateDir = path.join(home, ".openclaw");
    const workspace = path.join(stateDir, "workspace");
    fs.mkdirSync(workspace, { recursive: true });
    await writeOpenClawConfig(home, {
      gateway: { mode: "local" },
      plugins: { enabled: false },
      agents: { ownership: "explicit", entries: { scribe: { workspace } } },
    });
    await withEnvAsync({ OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" }, async () => {
      const current = databaseAt(stateDir, "scribe");
      const former = databaseAt(stateDir, "former");
      seedClaim({ databaseAgentId: "scribe", databasePath: current, key: "agent:scribe:now" });
      seedClaim({ databaseAgentId: "scribe", databasePath: former, key: "agent:scribe:retained" });
      await run({ stateDir, current, former });
    });
  });
}

const registeredPaths = () => listOpenClawRegisteredAgentDatabases().map((row) => row.path);

it("sets a former agent database aside so Doctor finishes and never finds it again", async () => {
  await withFormerStore(async ({ current, former }) => {
    const parked = path.join(path.dirname(former), "openclaw-agent.former");
    await repair();
    expect(fs.existsSync(former)).toBe(false);
    expect(fs.existsSync(parked)).toBe(true);
    expect(registeredPaths()).toEqual([current]);
    const retained = new DatabaseSync(parked, { readOnly: true });
    try {
      expect(retained.prepare("SELECT session_key FROM session_nodes").all()).toEqual([
        { session_key: "agent:scribe:retained" },
      ]);
    } finally {
      retained.close();
    }
    await repair();
    expect(fs.existsSync(former)).toBe(false);
    expect(registeredPaths()).toEqual([current]);
  });
});

it("finishes an interrupted set-aside on the next run", async () => {
  await withFormerStore(async ({ current, former }) => {
    await closeOpenClawAgentDatabasesAsync();
    writeConfigMachineState(`doctor.former-agent-database.v1.${sha256Hex(former)}`, "parked", {
      env: process.env,
    });
    fs.renameSync(former, path.join(path.dirname(former), "openclaw-agent.former"));
    await repair();
    expect(registeredPaths()).toEqual([current]);
  });
});

it("keeps the registry entry of a missing database that Doctor did not move", async () => {
  await withFormerStore(async ({ current, former }) => {
    await closeOpenClawAgentDatabasesAsync();
    fs.renameSync(former, path.join(path.dirname(former), "openclaw-agent.former"));
    await repair();
    expect(registeredPaths()).toEqual(expect.arrayContaining([current, former]));
  });
});

it("leaves a database that two agents have registered", async () => {
  await withFormerStore(async ({ former }) => {
    await closeOpenClawAgentDatabasesAsync();
    registerOpenClawAgentDatabase({ agentId: "clerk", path: former });
    const cfg: OpenClawConfig = {
      agents: { ownership: "explicit", entries: { scribe: {} } },
    };
    expect(checkFormerAgentDatabasesPending(cfg, { ...process.env })).toBe("none");
  });
});

it("leaves a database that another configured agent uses as its directory", async () => {
  await withFormerStore(async ({ stateDir, current, former }) => {
    const workspace = path.join(stateDir, "workspace");
    const env = { ...process.env };
    const cfg: OpenClawConfig = {
      agents: {
        ownership: "explicit",
        entries: {
          scribe: { workspace },
          clerk: { workspace, agentDir: path.dirname(former) },
        },
      },
    };
    expect(checkFormerAgentDatabasesPending(cfg, env)).toBe("none");
    expect(registeredPaths()).toEqual(expect.arrayContaining([current, former]));
  });
});

it("does not move a database whose own owner differs from its registry entry", async () => {
  await withFormerStore(async ({ former }) => {
    const cfg: OpenClawConfig = {
      agents: { ownership: "explicit", entries: { clerk: {} } },
    };
    await closeOpenClawAgentDatabasesAsync();
    unregisterOpenClawAgentDatabase({ agentId: "scribe", path: former });
    registerOpenClawAgentDatabase({ agentId: "clerk", path: former });
    const maintenance = createOpenClawDatabaseMaintenanceScope({
      schemaMaintenance: true,
      assertOwnerCurrent: () => {},
    });
    try {
      await maintenance.run(() => setAsideFormerAgentDatabases(cfg, { ...process.env }));
    } finally {
      await maintenance.close();
    }
    expect(fs.existsSync(former)).toBe(true);
  });
});
