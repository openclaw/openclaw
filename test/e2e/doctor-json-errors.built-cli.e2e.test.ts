import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { runCliProcessChild } from "../../src/cli/cli-process-child.test-helpers.js";
import { resourceWorkspaceKey } from "../../src/memory/memory-artifact-identity.js";
import { createCorePluginStateKeyedStore } from "../../src/plugin-state/plugin-state-store.js";
import { openOpenClawStateDatabase } from "../../src/state/openclaw-state-db.js";
import { closeStateDatabaseForTest } from "../../src/test-utils/database-cleanup.js";
import { withOpenClawTestState } from "../../src/test-utils/openclaw-test-state.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

describe("Doctor JSON runtime failures", () => {
  it("reports retired quarantine without changing mapped or uninitialized history", async ({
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
        const archive = (namespace: string) =>
          createCorePluginStateKeyedStore<unknown>({
            ownerId: "core:memory-artifact-provenance",
            namespace,
            maxEntries: 50_000,
            overflowPolicy: "reject-new",
          });
        const id = `doctor-mapped:${main}`;
        const resourceKey = resourceWorkspaceKey("", id);
        const localKey = resourceWorkspaceKey(main, null);
        const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
        await archive("workspace-resource-identities").register(resourceKey, {
          version: 1,
          id,
          hostRoot: main,
        });
        await archive(`workspace-resource-${resourceKey}`).register(
          `${resourceKey}:${sha256("MEMORY.md")}`,
          {
            version: 1,
            workspaceKey: resourceKey,
            relativePath: "MEMORY.md",
            fileHash: sha256(imported),
            originClass: "untrusted",
            observedAt: 1,
          },
        );
        const markers = () => archive("workspace-legacy-snapshots");
        await markers().register(localKey, { version: 1 });
        const before = await archive(`workspace-resource-${resourceKey}`).entries();
        expect(await markers().lookup(resourceWorkspaceKey(ops, null))).toBeUndefined();
        await closeStateDatabaseForTest();

        const result = await runCliProcessChild({
          nodeArgs: [path.resolve("dist/entry.js"), "doctor", "--non-interactive"],
          cwd: state.root,
          env: state.env,
          onTestFinished,
        });
        expect(stripVTControlCharacters(result.stdout).replace(/\s+/g, " ")).toContain(
          "Workspace memory files are no longer automatically quarantined.",
        );
        expect(result.signal).toBeNull();
        expect(result.code, result.stderr).toBe(0);
        expect(await archive(`workspace-resource-${resourceKey}`).entries()).toEqual(before);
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
