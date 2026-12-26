import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { registerConfigWriteListener, replaceConfigFile } from "../config/config.js";
import { createConfigIO } from "../config/io.factory.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { tryAcquireGatewayStateOwner } from "../infra/gateway-state-owner.js";
import { withPluginLifecycleLease } from "../plugins/plugin-lifecycle-lease.js";
import { createInstalledPluginIndex } from "../plugins/test-helpers/installed-plugin-index.js";
import {
  claimFirstLocalConfigWrite,
  withFirstLocalConfigWrite,
} from "../state/first-local-config-write.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { VERSION } from "../version.js";
import { agentsAddCommand } from "./agents.commands.add.js";
import { agentsTeamCreateCommand } from "./agents.commands.team.js";
import { configurePrompts } from "./configure.prompts.js";
import { runConfigureWizard } from "./configure.wizard.js";
import { ensureOnboardingAgent } from "./onboard-agent.js";
import * as probe from "./onboard-helpers.js";

it("recognizes the exclusively created database at the agent directory requested by agents add", async () => {
  await withOpenClawTestState({ label: "external-first-agent" }, async (state) => {
    const agentDir = path.join(state.root, "configured-agent-dir");
    await agentsAddCommand({
      name: "reader",
      workspace: state.workspaceDir,
      agentDir,
      nonInteractive: true,
      json: true,
    });
    expect((await fs.stat(path.join(agentDir, "openclaw-agent.sqlite"))).isFile()).toBe(true);
    const saved = await createConfigIO({ env: state.env, observe: false }).readConfigFileSnapshot({
      observe: false,
    });
    expect(saved.sourceConfig.meta?.migrations?.webFetchProvider).toBe(true);
    expect(saved.sourceConfig.tools?.web?.fetch?.provider).toBeUndefined();
  });
});

it.each(["fresh", "retained", "remote", "saved"] as const)(
  "preserves fetch routing in the first team member's commit on a %s profile",
  async (kind) => {
    await withOpenClawTestState({ label: "standalone-first-team" }, async (state) => {
      if (kind === "retained") {
        await state.writeText("agents/main/sessions/sessions.json", "{}");
      } else if (kind === "remote") {
        await state.writeConfig({ gateway: { mode: "remote" } });
      } else if (kind === "saved") {
        await state.writeConfig({ tools: { web: { fetch: { provider: "firecrawl" } } } });
      }
      let first: OpenClawConfig | undefined;
      const unsubscribe = registerConfigWriteListener(({ sourceConfig }) => {
        first ??= sourceConfig;
      });
      try {
        await agentsTeamCreateCommand({ workspaceRoot: state.workspaceDir, nonInteractive: true });
      } finally {
        unsubscribe();
      }
      expect.assert(first);
      const originalIds = kind === "remote" || kind === "saved" ? ["main"] : [];
      expect(Object.keys(first.agents?.entries ?? {})).toEqual([...originalIds, "coordinator"]);
      const saved = (
        await createConfigIO({ env: state.env, observe: false }).readConfigFileSnapshot({
          observe: false,
        })
      ).sourceConfig;
      expect(Object.keys(saved.agents?.entries ?? {})).toEqual([
        ...originalIds,
        "coordinator",
        "researcher",
        "writer",
        "reviewer",
      ]);
      for (const config of [first, saved]) {
        expect(config.meta?.migrations?.webFetchProvider).toBe(kind === "fresh" ? true : undefined);
        expect(config.tools?.web?.fetch?.provider).toBe(kind === "saved" ? "firecrawl" : undefined);
      }
      if (kind === "remote") {
        expect(saved.gateway?.mode).toBe("remote");
      }
    });
  },
);

it("does not carry a failed first team write into a later config commit", async () => {
  await withOpenClawTestState({ label: "failed-first-team" }, async (state) => {
    const rename = fsSync.renameSync;
    const failure = vi.spyOn(fsSync, "renameSync").mockImplementation((from, to) => {
      if (to === state.configPath) {
        throw new Error("first team config write failed");
      }
      return rename(from, to);
    });
    try {
      await expect(
        agentsTeamCreateCommand({ workspaceRoot: state.workspaceDir, nonInteractive: true }),
      ).rejects.toThrow("first team config write failed");
    } finally {
      failure.mockRestore();
    }
    await expect(fs.stat(state.configPath)).rejects.toMatchObject({ code: "ENOENT" });
    await replaceConfigFile({ sourceConfig: { gateway: { mode: "local" } } });
    const saved = await createConfigIO({ env: state.env, observe: false }).readConfigFileSnapshot({
      observe: false,
    });
    expect(saved.sourceConfig.meta?.migrations?.webFetchProvider).toBeUndefined();
  });
});

it("does not issue freshness for a pre-existing configured external agent database", async () => {
  await withOpenClawTestState({ label: "retained-external-agent" }, async (state) => {
    const agentDir = path.join(state.root, "external-agent");
    await fs.mkdir(agentDir);
    const file = path.join(agentDir, "openclaw-agent.sqlite");
    {
      using db = new DatabaseSync(file);
      db.exec("CREATE TABLE prior_agent (id INTEGER PRIMARY KEY)");
    }
    const before = await fs.readFile(file);
    await withFirstLocalConfigWrite(
      async (write) => {
        expect(write).toBeUndefined();
      },
      undefined,
      state.env,
      { agents: { entries: { reader: { agentDir } } } },
    );
    expect(await fs.readFile(file)).toEqual(before);
  });
});

it("records a fresh local configure write when the selected channel stages a store credential", async () => {
  await withOpenClawTestState({ label: "first-channel-credential" }, async (state) => {
    const selected = vi
      .spyOn(configurePrompts, "select")
      .mockResolvedValueOnce("local")
      .mockResolvedValueOnce("channels")
      .mockResolvedValueOnce("configure")
      .mockResolvedValueOnce("__continue");
    const setup = vi
      .spyOn(await import("../flows/channel-setup.js"), "setupChannels")
      .mockImplementation(async (cfg) => ({
        ...cfg,
        channels: { telegram: { enabled: true, botToken: "fixture-first-channel-value" } },
      }));
    const network = vi.spyOn(probe, "probeGatewayReachable").mockResolvedValue({ ok: false });
    try {
      await runConfigureWizard({});
      const saved = await createConfigIO({ env: state.env, observe: false }).readConfigFileSnapshot(
        { observe: false },
      );
      expect(saved.sourceConfig.channels?.telegram?.botToken).toMatchObject({ source: "store" });
      expect(saved.sourceConfig.meta?.migrations?.webFetchProvider).toBe(true);
      expect(saved.sourceConfig.tools?.web?.fetch?.provider).toBeUndefined();
    } finally {
      network.mockRestore();
      setup.mockRestore();
      selected.mockRestore();
    }
  });
});

it("persists the fresh choice in the first agent commit without an enclosing plugin lease", async () => {
  await withOpenClawTestState({ label: "fresh-wizard-agent" }, async (state) => {
    await ensureOnboardingAgent({
      config: { gateway: { mode: "local" } },
      workspace: state.workspaceDir,
      firstAgent: { name: "main" },
      skipBootstrap: true,
    });
    const saved = await createConfigIO({ env: state.env, observe: false }).readConfigFileSnapshot({
      observe: false,
    });
    expect(saved.sourceConfig.meta?.migrations?.webFetchProvider).toBe(true);
    expect(saved.sourceConfig.tools?.web?.fetch?.provider).toBeUndefined();
  });
});

const local = { gateway: { mode: "local" }, wizard: { lastRunVersion: VERSION } } as const;

it.each([
  "own lease",
  "prior plugin index before claim",
  "concurrent database",
  "different profile",
  "remote",
  "ended scope",
] as const)("records first setup only for its own local commit: %s", async (kind) => {
  await withOpenClawTestState({ label: "first-config-scope" }, async (state) => {
    const io = createConfigIO({ env: state.env, observe: false });
    const snapshot = await io.readConfigFileSnapshot({ observe: false });
    const result = await withFirstLocalConfigWrite(
      async (firstWrite) => {
        expect.assert(firstWrite);
        if (kind === "ended scope") {
          return firstWrite;
        }
        if (kind === "concurrent database") {
          const db = state.statePath("state", "openclaw.sqlite");
          await fs.mkdir(path.dirname(db), { recursive: true });
          using retained = new DatabaseSync(db);
          retained.exec("CREATE TABLE retained (id INTEGER PRIMARY KEY)");
          expect(
            await claimFirstLocalConfigWrite(
              firstWrite,
              snapshot,
              local,
              state.env,
              state.stateDir,
            ),
          ).toBeUndefined();
          return undefined;
        }
        if (kind === "different profile") {
          expect(
            await claimFirstLocalConfigWrite(firstWrite, snapshot, local, state.env, state.root),
          ).toBeUndefined();
          expect(
            await claimFirstLocalConfigWrite(
              firstWrite,
              snapshot,
              local,
              state.env,
              state.stateDir,
            ),
          ).toBeUndefined();
          return undefined;
        }
        await withPluginLifecycleLease({ env: state.env }, async () => {
          if (kind === "own lease") {
            const competitor = tryAcquireGatewayStateOwner(
              state.statePath("state", "openclaw.sqlite"),
            );
            try {
              expect(competitor).toBeNull();
            } finally {
              competitor?.release();
            }
          }
          if (kind === "prior plugin index before claim") {
            using concurrent = new DatabaseSync(state.statePath("state", "openclaw.sqlite"));
            concurrent
              .prepare(
                "INSERT INTO config_machine_state (state_key, value_json, updated_at_ms) VALUES (?, ?, ?)",
              )
              .run(
                "plugins.installedIndex",
                JSON.stringify({
                  revision: 1,
                  index: createInstalledPluginIndex({ hostContractVersion: "2026.12.19" }),
                }),
                1,
              );
          }
          await replaceConfigFile({
            sourceConfig: kind === "remote" ? { gateway: { mode: "remote" } } : local,
            writeOptions: { firstLocalConfigWrite: firstWrite },
          });
        });
        const saved = await io.readConfigFileSnapshot({ observe: false });
        expect(saved.sourceConfig.meta?.migrations?.webFetchProvider).toBe(
          kind === "own lease" ? true : undefined,
        );
        expect(saved.sourceConfig.tools?.web?.fetch?.provider).toBeUndefined();
        return undefined;
      },
      snapshot,
      state.env,
    );
    if (kind === "own lease") {
      const after = tryAcquireGatewayStateOwner(state.statePath("state", "openclaw.sqlite"));
      try {
        expect(after).not.toBeNull();
      } finally {
        after?.release();
      }
    }
    if (kind === "ended scope") {
      expect.assert(result);
      expect(
        await claimFirstLocalConfigWrite(result, snapshot, local, state.env, state.stateDir),
      ).toBeUndefined();
    }
  });
});

it.each(["remote", "imported", "read-only"] as const)(
  "does not issue a local first-write receipt for %s input",
  async (kind) => {
    await withOpenClawTestState({ label: "first-config-ineligible" }, async (state) => {
      const env =
        kind === "read-only" ? { ...state.env, OPENCLAW_CONFIG_READONLY: "1" } : state.env;
      const source =
        kind === "imported"
          ? { meta: { lastTouchedVersion: "2026.12.19" } }
          : { gateway: { mode: kind === "remote" ? ("remote" as const) : ("local" as const) } };
      await withFirstLocalConfigWrite(
        async (write) => {
          expect(write).toBeUndefined();
        },
        undefined,
        env,
        source,
      );
      await expect(fs.stat(state.configPath)).rejects.toMatchObject({ code: "ENOENT" });
    });
  },
);

it.each([
  "config",
  "legacy sessions",
  "in-place database",
  ...(process.platform === "win32" ? [] : (["database permission change"] as const)),
] as const)(
  "does not publish stale first-setup evidence after a concurrent %s write",
  async (kind) => {
    await withOpenClawTestState({ label: "first-config-commit" }, async (state) => {
      await withFirstLocalConfigWrite(
        async (firstLocalConfigWrite) => {
          expect.assert(firstLocalConfigWrite);
          await withPluginLifecycleLease({ env: state.env }, async () => {
            await expect(
              replaceConfigFile({
                sourceConfig: local,
                writeOptions: {
                  firstLocalConfigWrite,
                  beforeCommit: async () => {
                    if (kind === "config") {
                      await state.writeConfig({ gateway: { mode: "remote" } });
                    } else if (kind === "database permission change") {
                      await fs.chmod(state.statePath("state", "openclaw.sqlite"), 0o400);
                    } else if (kind === "in-place database") {
                      using concurrent = new DatabaseSync(
                        state.statePath("state", "openclaw.sqlite"),
                      );
                      concurrent
                        .prepare(
                          "INSERT INTO config_machine_state (state_key, value_json, updated_at_ms) VALUES (?, ?, ?)",
                        )
                        .run("prior-profile", "{}", 1);
                    } else {
                      await state.writeText("agents/main/sessions/sessions.json", "{}");
                    }
                  },
                },
              }),
            ).rejects.toThrow(/changed/iu);
          });
        },
        undefined,
        state.env,
      );
      if (kind === "config") {
        expect(JSON.parse(await fs.readFile(state.configPath, "utf8"))).toEqual({
          gateway: { mode: "remote" },
        });
      } else {
        await expect(fs.stat(state.configPath)).rejects.toMatchObject({ code: "ENOENT" });
      }
    });
  },
);
