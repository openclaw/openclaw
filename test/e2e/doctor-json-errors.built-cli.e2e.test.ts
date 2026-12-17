import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  admitAgentWorkspaceMemoryResource,
  registerAgentWorkspaceAccess,
} from "../../src/agents/workspace-access.js";
import { runCliProcessChild } from "../../src/cli/cli-process-child.test-helpers.js";
import { resourceWorkspaceKey } from "../../src/memory/memory-artifact-identity.js";
import { recordMemoryArtifactWriteProvenance } from "../../src/memory/memory-artifact-provenance.js";
import { createCorePluginStateKeyedStore } from "../../src/plugin-state/plugin-state-store.js";
import { openOpenClawStateDatabase } from "../../src/state/openclaw-state-db.js";
import { closeStateDatabaseForTest } from "../../src/test-utils/database-cleanup.js";
import { withOpenClawTestState } from "../../src/test-utils/openclaw-test-state.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

describe("Doctor JSON runtime failures", () => {
  it("keeps memory provenance inspection read-only for mapped and uninitialized workspaces", async ({
    onTestFinished,
  }) => {
    await withOpenClawTestState(
      {
        scenario: "minimal",
        env: {
          OPENCLAW_DISABLE_BUNDLED_PLUGINS: "0",
          OPENCLAW_BUNDLED_PLUGINS_DIR: path.resolve("dist/extensions"),
          OPENCLAW_NO_RESPAWN: "1",
        },
      },
      async (state) => {
        const main = state.path("workspaces", "main");
        const ops = state.path("workspaces", "ops");
        const imported = "Synthetic imported memory\n";
        for (const workspace of [main, ops]) {
          await fs.mkdir(workspace, { recursive: true });
          await fs.writeFile(path.join(workspace, "MEMORY.md"), imported);
        }
        await state.writeConfig({
          gateway: { mode: "local" },
          agents: {
            ownership: "explicit",
            entries: { main: { workspace: main }, ops: { workspace: ops } },
          },
          plugins: {
            enabled: true,
            slots: { memory: "memory-core" },
            entries: { "memory-core": { enabled: true } },
          },
        });
        openOpenClawStateDatabase({ env: state.env });
        await recordMemoryArtifactWriteProvenance({
          workspaceDir: main,
          resourceId: null,
          relativePath: "MEMORY.md",
          contentBefore: "",
          contentBeforeExists: false,
          contentAfter: imported,
          originClass: "untrusted",
          observedAt: 1,
        });
        const id = `doctor-mapped:${main}`;
        const release = registerAgentWorkspaceAccess(state.path("workspaces", "remote"), {
          memoryResource: { version: 1, id, hostRoot: main },
          bridge: {
            readFile: ({ filePath }) => fs.readFile(path.join(main, filePath)),
            writeFile: async () => {},
            stat: async () => null,
          },
        });
        try {
          await admitAgentWorkspaceMemoryResource(id);
        } finally {
          release();
        }
        const markers = () =>
          createCorePluginStateKeyedStore<{ version: 1 }>({
            ownerId: "core:memory-artifact-provenance",
            namespace: "workspace-legacy-snapshots",
            maxEntries: 50_000,
            overflowPolicy: "reject-new",
          });
        expect(await markers().lookup(resourceWorkspaceKey(main, null))).toEqual({ version: 1 });
        expect(await markers().lookup(resourceWorkspaceKey(ops, null))).toBeUndefined();
        await closeStateDatabaseForTest();

        const result = await runCliProcessChild({
          nodeArgs: [
            path.resolve("dist/entry.js"),
            "doctor",
            "--lint",
            "--only",
            "core/doctor/memory-provenance",
            "--json",
          ],
          cwd: state.root,
          env: state.env,
          onTestFinished,
        });
        const report = JSON.parse(result.stdout);
        expect(report.checksRun, result.stderr).toBeGreaterThan(0);
        expect(report.findings, JSON.stringify(report.findings)).toEqual([
          expect.objectContaining({
            checkId: "core/doctor/memory-provenance",
            severity: "warning",
            path: path.join(main, "MEMORY.md"),
            message: expect.stringContaining("untrusted"),
          }),
        ]);
        expect(result.signal).toBeNull();
        expect(result.code, result.stderr).toBe(1);
        expect(await markers().lookup(resourceWorkspaceKey(ops, null))).toBeUndefined();
      },
    );
  });

  it("owns JSON runtime failures before findings at the built CLI entrypoint", async () => {
    const root = tempDirs.make("openclaw-doctor-json-error-");
    const entry = pathToFileURL(path.resolve("dist/entry.js"));
    const health = new URL("./plugin-sdk/health.js", entry);
    const token = "fixture-secret-1234567890";
    const preload = `
      import { registerHealthCheck } from ${JSON.stringify(health.href)};
      registerHealthCheck({
        id: ${JSON.stringify(`core/doctor/collision?token=${token}`)},
        kind: "plugin", description: "Synthetic collision",
        async detect() { return []; },
      });
    `;
    const result = await runCliProcessChild({
      nodeArgs: [
        "--import",
        `data:text/javascript,${encodeURIComponent(preload)}`,
        fileURLToPath(entry),
        "doctor",
        "--lint",
        "--json",
      ],
      cwd: root,
      env: {
        PATH: path.dirname(process.execPath),
        HOME: root,
        USERPROFILE: root,
        OPENCLAW_HOME: root,
        OPENCLAW_STATE_DIR: path.join(root, "state"),
        OPENCLAW_CONFIG_PATH: path.join(root, "openclaw.json"),
        OPENCLAW_NO_RESPAWN: "1",
        NODE_DISABLE_COMPILE_CACHE: "1",
        NO_COLOR: "1",
      },
    });

    const message = expect.stringContaining(
      "health check already registered: core/doctor/collision",
    );
    expect(JSON.parse(result.stdout)).toEqual({
      schemaVersion: 1,
      ok: false,
      status: "blocked",
      checksRun: 0,
      checksSkipped: 0,
      findings: [
        {
          checkId: "core/doctor/lint-inspection",
          severity: "error",
          source: "doctor",
          message,
          fixHint: "Resolve this inspection error, then rerun `openclaw doctor --lint`.",
        },
      ],
      error: {
        type: "cli_error",
        message,
      },
    });
    expect(result.stdout).not.toContain(token);
    expect(result.signal).toBeNull();
    expect(result.code, result.stderr).toBe(2);
    expect(result.stderr).toBe("");
  });
});
