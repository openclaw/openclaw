import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { listOpenClawRegisteredAgentDatabases } from "../state/openclaw-agent-db-registry.js";
import {
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
} from "../state/openclaw-agent-db.js";
import { createOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-db-async-lifecycle.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  archiveFormerAgentDatabases,
  findFormerAgentDatabasePaths,
  hasFormerAgentDatabaseWork,
} from "./doctor-former-agent-database.js";

afterEach(async () => {
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
});

type Fixture = {
  env: NodeJS.ProcessEnv;
  former: string;
  root: string;
  archive: (version: number) => string;
};

const scribe: OpenClawConfig = { agents: { ownership: "explicit", entries: { scribe: {} } } };

async function withFormer(agentId: string, run: (fixture: Fixture) => Promise<void>) {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const former = state.statePath("agents", "former", "agent", "openclaw-agent.sqlite");
    openOpenClawAgentDatabase({ agentId, env: state.env, path: former });
    await closeOpenClawAgentDatabasesAsync();
    await run({
      env: state.env,
      former,
      root: state.statePath("agents", "former"),
      archive: (version) => state.statePath("archive", "agents", "former", String(version)),
    });
  });
}

async function repair(cfg: OpenClawConfig, env: NodeJS.ProcessEnv) {
  await closeOpenClawStateDatabaseAsync();
  const maintenance = createOpenClawDatabaseMaintenanceScope({
    schemaMaintenance: true,
    assertOwnerCurrent: () => {},
  });
  try {
    return await maintenance.run(() => archiveFormerAgentDatabases(cfg, env));
  } finally {
    await maintenance.close();
  }
}

const registered = (env: NodeJS.ProcessEnv) =>
  listOpenClawRegisteredAgentDatabases({ env, includeIncompatibleSchemaVersions: true }).map(
    (row) => row.path,
  );

describe("former agent folders: behavior no other test pins", () => {
  it("moves and unregisters nothing without schema maintenance (holds steady)", async () => {
    await withFormer("scribe", async ({ env, former, archive }) => {
      expect(await archiveFormerAgentDatabases(scribe, env)).toEqual({
        changes: [],
        warnings: [],
      });
      expect(fs.existsSync(former)).toBe(true);
      expect(registered(env)).toContain(former);
      expect(fs.existsSync(archive(1))).toBe(false);
    });
  });

  it("finding and probing for work changes nothing on disk (holds steady)", async () => {
    await withFormer("scribe", async ({ env, former, archive }) => {
      expect(findFormerAgentDatabasePaths(scribe, env)).toEqual([former]);
      expect(hasFormerAgentDatabaseWork(scribe, env)).toBe(true);
      expect(fs.existsSync(former)).toBe(true);
      expect(fs.existsSync(archive(1))).toBe(false);
    });
  });

  it("never overwrites an earlier archive of the same folder (holds steady)", async () => {
    await withFormer("scribe", async ({ env, archive }) => {
      fs.mkdirSync(archive(1), { recursive: true });
      fs.writeFileSync(path.join(archive(1), "keep.txt"), "earlier");
      await repair(scribe, env);
      expect(fs.readFileSync(path.join(archive(1), "keep.txt"), "utf8")).toBe("earlier");
      expect(fs.existsSync(path.join(archive(2), "agent", "openclaw-agent.sqlite"))).toBe(true);
    });
  });

  it.each(["OPENCLAW_AGENT_DIR", "PI_CODING_AGENT_DIR"])(
    "keeps a folder that %s points into (holds steady)",
    async (name) => {
      await withFormer("scribe", async ({ env, former }) => {
        const result = await repair(scribe, { ...env, [name]: path.dirname(former) });
        expect(result.warnings.join("\n")).toContain(name);
        expect(fs.existsSync(former)).toBe(true);
      });
    },
  );

  it("keeps a folder holding another registered database (holds steady)", async () => {
    await withFormer("scribe", async ({ env, former }) => {
      openOpenClawAgentDatabase({
        agentId: "scribe",
        env,
        path: path.join(path.dirname(former), "second.sqlite"),
      });
      await closeOpenClawAgentDatabasesAsync();
      await repair(scribe, env);
      expect(fs.existsSync(former)).toBe(true);
    });
  });

  it("keeps a folder whose sessions directory is a link (holds steady)", async () => {
    await withFormer("scribe", async ({ env, former, root }) => {
      const elsewhere = `${root}-elsewhere`;
      fs.mkdirSync(elsewhere);
      fs.symlinkSync(elsewhere, path.join(root, "sessions"), "junction");
      await repair(scribe, env);
      expect(fs.existsSync(former)).toBe(true);
    });
  });

  // Current behavior of the branch, reported as a likely defect: an unreadable config
  // reaches this step as {}, whose only agent is "main".
  it("archives a database of main under another folder when the config is empty (holds steady)", async () => {
    await withFormer("main", async ({ env, former, archive }) => {
      await repair({}, env);
      expect(fs.existsSync(former)).toBe(false);
      expect(fs.existsSync(path.join(archive(1), "agent", "openclaw-agent.sqlite"))).toBe(true);
    });
  });

  it("says nothing and does nothing on a second repair (holds steady)", async () => {
    await withFormer("scribe", async ({ env, archive }) => {
      await repair(scribe, env);
      expect(await repair(scribe, env)).toEqual({ changes: [], warnings: [] });
      expect(fs.existsSync(archive(2))).toBe(false);
    });
  });
});
