import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { collectPluginReloadTargets } from "../cli/update-cli/update-command-plugin-records.js";
import { createRetainedUpdateRecovery } from "../infra/update-retained-recovery.test-support.js";
import { getUpdateRunAsync } from "../infra/update-run-reader.js";
import { createUpdateRunAsync } from "../infra/update-run-write.async.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { VERSION } from "../version.js";
import { node, repository, root } from "./prepare.test-support.js";
import { prepareUpdate } from "./run.js";

export function registerAlreadyCurrentUpdateTests() {
  describe("already-current update", () => {
    it("settles foreign running history without refusing modern preparation", async () => {
      const { checkout, sha } = await repository();
      vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
      vi.stubEnv("GIT_COMMIT", sha);
      openOpenClawStateDatabase({ env: process.env });
      try {
        const prior = await createUpdateRunAsync({ trigger: "cli" });
        const runtime = { root: checkout, nodePath: node, version: VERSION, buildId: "fixture" };
        createRetainedUpdateRecovery({ runId: prior.runId, from: runtime, to: runtime });
        const current = await createUpdateRunAsync({ trigger: "cli" });
        expect(
          await prepareUpdate({
            runId: current.runId,
            runningRoot: checkout,
            runningVersion: VERSION,
            channel: "dev",
            node,
          }),
        ).toMatchObject({ status: "current" });
        expect(await getUpdateRunAsync(prior.runId)).toMatchObject({
          status: "failed",
          reason: "interrupted",
        });
        expect(await getUpdateRunAsync(current.runId)).toMatchObject({ reason: "already-current" });
      } finally {
        await closeOpenClawStateDatabaseAsync();
        closeOpenClawStateDatabaseForTest();
      }
    });

    const pluginResult = (overrides: object) => ({
      status: "ok",
      changed: false,
      warnings: [],
      sync: { changed: false, switchedToBundled: [], switchedToNpm: [], warnings: [], errors: [] },
      npm: { changed: false, outcomes: [] },
      integrityDrifts: [],
      ...overrides,
    });
    const linked =
      'Retained linked plugin "irc" at extensions/irc; update this plugin at its source.';

    it.each([
      {
        name: "a change despite a runtime security warning",
        result: pluginResult({
          changed: true,
          reloadTargets: collectPluginReloadTargets(
            {},
            { example: { source: "git", gitCommit: "a" } },
          ),
        }),
        changed: true,
        detail: undefined,
        exitCode: 0,
      },
      {
        name: "a timestamp-only rewrite without requesting a restart",
        result: pluginResult({
          changed: false,
          reloadTargets: collectPluginReloadTargets(
            { example: { source: "git", gitCommit: "a", resolvedAt: "2026-11-28" } },
            { example: { source: "git", gitCommit: "a", resolvedAt: "2026-11-29" } },
          ),
        }),
        changed: false,
        detail: undefined,
        exitCode: 0,
      },
      {
        name: "a switch to a bundled plugin after removing its install record",
        result: pluginResult({
          changed: true,
          reloadTargets: collectPluginReloadTargets(
            { example: { source: "git", gitCommit: "a" } },
            {},
          ),
          sync: {
            changed: true,
            switchedToBundled: ["example"],
            switchedToNpm: [],
            warnings: [],
            errors: [],
          },
        }),
        changed: true,
        detail: undefined,
        exitCode: 0,
      },
      ...["an OpenClaw peer-link repair", "a stale npm-over-bundled removal"].map((name) => ({
        name,
        result: pluginResult({ changed: true, reloadTargets: [] }),
        changed: true,
        detail: undefined,
        exitCode: 0,
      })),
      {
        // The existing updater's warning result is a note, not a failed step.
        name: "a warning note",
        result: pluginResult({
          status: "warning",
          sync: {
            changed: false,
            switchedToBundled: [],
            switchedToNpm: [],
            warnings: [linked],
            errors: [],
          },
        }),
        changed: false,
        detail: linked,
        exitCode: 0,
      },
      {
        name: "a plugin failure without failing the core update",
        result: pluginResult({ status: "error", reason: "fixture plugin update failed" }),
        changed: false,
        detail: "fixture plugin update failed\nRun `openclaw plugins update --all` to retry.",
        exitCode: 0,
      },
      {
        name: "the CLI refusal after a runtime security warning",
        result: pluginResult({ status: "error" }),
        changed: false,
        detail:
          "OpenClaw refused shared state schema mutation because another Gateway owns that state directory.\nRun `openclaw plugins update --all` to retry.",
        exitCode: 1,
      },
    ])("still maintains plugins with the serving code and records $name", async (expected) => {
      const { checkout, sha } = await repository();
      vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
      // The serving build was made from the target commit.
      vi.stubEnv("GIT_COMMIT", sha);
      // The serving release's own `update plugins`: records its argv and prints its result.
      await fs.writeFile(
        path.join(checkout, "openclaw.mjs"),
        [
          "import fs from 'node:fs';",
          "fs.writeFileSync('plugins-argv.json', JSON.stringify(process.argv.slice(2)));",
          "process.stderr.write('openclaw: SECURITY WARNING: upgrade Node to the recommended security patch level.\\n');",
          expected.exitCode === 0
            ? `console.log(${JSON.stringify(JSON.stringify(expected.result))});`
            : "process.stderr.write('[openclaw] The CLI command failed.\\n[openclaw] Reason: OpenClaw refused shared state schema mutation because another Gateway owns that state directory.\\n[openclaw] Another OpenClaw process is using your data. Wait for it to finish before trying again.\\n');",
          `process.exitCode = ${expected.exitCode};`,
        ].join("\n"),
      );
      try {
        openOpenClawStateDatabase({ env: process.env });
        const run = await createUpdateRunAsync({
          trigger: "cli",
          before: { version: "2026.11.21" },
        });
        const outcome = await prepareUpdate({
          runId: run.runId,
          runningRoot: checkout,
          runningVersion: "2026.11.21",
          channel: "dev",
          sha,
          node,
          acceptCapabilities: expected.changed,
        });
        expect(outcome).toMatchObject({ status: "current", pluginsChanged: expected.changed });
        expect(
          JSON.parse(await fs.readFile(path.join(checkout, "plugins-argv.json"), "utf8")),
        ).toEqual([
          "update",
          "plugins",
          "--json",
          "--channel",
          "dev",
          "--timeout",
          expect.stringMatching(/^\d+$/),
          ...(expected.changed ? ["--accept-capabilities"] : []),
        ]);
        const record = await getUpdateRunAsync(run.runId);
        expect(record).toMatchObject({ status: "skipped", reason: "already-current" });
        const plugins = record?.steps.find(({ step }) => step === "plugins");
        expect(plugins?.status).toBe(expected.result.status === "error" ? "failed" : "completed");
        expect(plugins?.detail).toBe(expected.detail);
      } finally {
        await closeOpenClawStateDatabaseAsync();
        closeOpenClawStateDatabaseForTest();
      }
    });
  });
}
