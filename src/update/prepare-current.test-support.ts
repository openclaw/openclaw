import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { collectPluginReloadTargets } from "../cli/update-cli/update-command-plugin-records.js";
import {
  createPluginMaintenanceRetry,
  renderUpdateRunSummary,
} from "../infra/update-run-notice.js";
import { selectUpdateOwedSteps } from "../infra/update-run-owed-step.js";
import { getUpdateRunAsync, listUpdateRunsAsync } from "../infra/update-run-reader.js";
import * as writes from "../infra/update-run-write.async.js";
import {
  createUpdateRunAsync,
  finishUpdateRunAsync,
  recordUpdateRunStepAsync,
} from "../infra/update-run-write.async.js";
import { isRequiredUpdateRunStep } from "../infra/update-run-write.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { node, repository, root } from "./prepare.test-support.js";
import { prepareUpdate } from "./run.js";

export function registerAlreadyCurrentUpdateTests() {
  describe("already-current update", () => {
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
        name: "optional history on a clean no-op under load",
        clean: true,
        result: pluginResult({ reloadTargets: [] }),
        changed: false,
        detail: undefined,
        settles: true,
        exitCode: 0,
      },
      ...[["bundled"], []].map((bootActivationIds) => ({
        name: bootActivationIds.length
          ? "a bundled shadow removal and a named publication together"
          : "an unnamed peer repair and a named publication together",
        result: pluginResult({
          changed: true,
          bootActivationIds,
          reloadTargets: [{ pluginId: "example", installHash: "1".repeat(64) }],
        }),
        activationIds: bootActivationIds.length ? ["example", "bundled"] : [],
        changed: true,
        detail: undefined,
        settles: false,
        exitCode: 0,
      })),
      ...[false, true].map((namedFirst) => ({
        name: namedFirst
          ? "a targetless repair after a named repair"
          : "a named repair after a targetless repair",
        namedFirst,
        activated: false,
        result: pluginResult({
          changed: true,
          reloadTargets: namedFirst ? [] : [{ pluginId: "example", installHash: "1".repeat(64) }],
        }),
        changed: true,
        detail: undefined,
        settles: false,
        exitCode: 0,
      })),
      {
        name: "a refused handoff after publishing plugin changes",
        result: pluginResult({ changed: true, reloadTargets: [] }),
        changed: true,
        refused: true,
        exitCode: 0,
        detail: undefined,
        settles: false,
      },
      {
        name: "a partial publication despite another plugin refusal",
        result: pluginResult({
          changed: true,
          status: "warning",
          reloadTargets: [{ pluginId: "example", installHash: "1".repeat(64) }],
          npm: {
            changed: true,
            outcomes: [{ pluginId: "other", status: "error", message: "refused" }],
          },
        }),
        changed: true,
        detail: "refused",
        partial: true,
        settles: false,
        exitCode: 0,
      },
      ...[
        { name: "a failed download without publication", failedReload: undefined, changed: false },
        { name: "a failed core-update reload", failedReload: ["example"], changed: true },
        { name: "an explicit boot-wide repair", failedReload: [], changed: true },
        { name: "a legacy failed reload", failedReload: undefined, changed: true },
      ].map(({ name, failedReload, changed }) => ({
        name: "an unchanged retry after " + name,
        result: pluginResult({ reloadTargets: [] }),
        changed,
        detail: undefined,
        settles: !changed,
        failedReload,
        exitCode: 0,
      })),
      ...[false, true].map((activated) => ({
        name: activated
          ? "an unchanged retry after activation"
          : "an unchanged retry before activation",
        result: pluginResult({ reloadTargets: [] }),
        changed: !activated,
        detail: undefined,
        settles: activated,
        activated,
        exitCode: 0,
      })),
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
        settles: false,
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
        settles: true,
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
        settles: false,
        exitCode: 0,
      },
      ...["an OpenClaw peer-link repair", "a stale npm-over-bundled removal"].map((name) => ({
        name,
        result: pluginResult({ changed: true, reloadTargets: [] }),
        changed: true,
        detail: undefined,
        settles: false,
        exitCode: 0,
      })),
      ...["plugin-config-conflict", "plugin-convergence"].map((reason) => ({
        name: reason,
        result: pluginResult({ status: "warning", warnings: [{ reason, message: "deferred" }] }),
        changed: false,
        detail: "deferred",
        settles: false,
        exitCode: 0,
      })),
      {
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
        settles: true,
        exitCode: 0,
      },
      {
        name: "a required plugin failure without replacing the current core",
        result: pluginResult({ status: "error", reason: "fixture plugin update failed" }),
        changed: false,
        detail: "fixture plugin update failed",
        settles: false,
        exitCode: 0,
      },
      {
        name: "the CLI refusal after a runtime security warning",
        result: pluginResult({ status: "error" }),
        changed: false,
        detail:
          "OpenClaw refused shared state schema mutation because another Gateway owns that state directory.",
        settles: false,
        exitCode: 1,
      },
    ])("still maintains plugins with the serving code and records $name", async (expected) => {
      const { checkout, sha } = await repository();
      vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
      vi.stubEnv("GIT_COMMIT", sha);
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
        const prior = await createUpdateRunAsync({ trigger: "cli" });
        await finishUpdateRunAsync(prior.runId, {
          status: "succeeded",
          ...("failedReload" in expected ? { after: { version: "2026.11.21" } } : {}),
        });
        if (!("partial" in expected) && !("clean" in expected)) {
          await recordUpdateRunStepAsync(prior.runId, {
            step: "plugins",
            status: "failed",
            ...("failedReload" in expected
              ? {
                  pluginActivationIds: expected.failedReload,
                  failureFacts: [
                    createPluginMaintenanceRetry(expected.changed ? "reload" : "update", [
                      "example",
                    ]).fact,
                  ],
                }
              : {}),
          });
        }
        if ("activated" in expected) {
          const repair = await createUpdateRunAsync({ trigger: "cli" });
          await recordUpdateRunStepAsync(repair.runId, {
            step: "plugins",
            status: "pending",
            pluginActivationIds: "namedFirst" in expected && expected.namedFirst ? ["example"] : [],
          });
          await finishUpdateRunAsync(repair.runId, {
            status: "skipped",
            reason: "already-current",
            after: { version: "2026.11.21" },
          });
          if (expected.activated) {
            await recordUpdateRunStepAsync(repair.runId, {
              step: "plugins",
              status: "completed",
              settlePluginConvergence: true,
            });
          }
        }
        const run = await createUpdateRunAsync({
          trigger: "cli",
          before: { version: "2026.11.21" },
        });
        if ("refused" in expected || "clean" in expected) {
          const record = writes.recordUpdateRunStepAsync;
          vi.spyOn(writes, "recordUpdateRunStepAsync").mockImplementation((id, step, options) =>
            step.step === "plugins"
              ? isRequiredUpdateRunStep(step)
                ? Promise.reject(Object.assign(new Error("busy"), { code: "overloaded" }))
                : Promise.resolve(undefined)
              : record(id, step, options),
          );
        }
        const outcome = await prepareUpdate({
          runId: run.runId,
          runningRoot: checkout,
          runningVersion: "2026.11.21",
          channel: "dev",
          sha,
          node,
          acceptCapabilities: expected.changed,
        });
        if ("refused" in expected) {
          expect(outcome).toMatchObject({
            status: "failed",
            message: expect.stringMatching(/plugin files changed.*openclaw gateway restart/i),
          });
          const failed = await getUpdateRunAsync(run.runId);
          expect(failed && renderUpdateRunSummary(failed)).toContain("openclaw gateway restart");
          expect(selectUpdateOwedSteps(await listUpdateRunsAsync({ limit: 2 }))).toHaveLength(1);
          return;
        }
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
        if ("clean" in expected) {
          expect(plugins).toBeUndefined();
          expect(selectUpdateOwedSteps(await listUpdateRunsAsync({ limit: 2 }))).toEqual([]);
          return;
        }
        if (expected.changed) {
          expect(record?.after.version).toBe("2026.11.21");
          if ("partial" in expected) {
            expect(record && renderUpdateRunSummary(record)).toContain(
              "openclaw plugins update other",
            );
            expect(plugins?.status).toBe("failed");
            expect(plugins?.endedAtMs).toBeDefined();
            expect(plugins?.pluginActivationIds).toEqual(["example"]);
            expect(plugins?.failureFacts).toHaveLength(1);
          } else {
            expect(plugins?.status).toBe("pending");
            expect(plugins?.endedAtMs).toBeUndefined();
          }
          if ("activationIds" in expected) {
            expect(plugins?.pluginActivationIds).toEqual(expected.activationIds);
          }
          if ("namedFirst" in expected) {
            expect(plugins?.pluginActivationIds).toEqual([]);
          }
        } else {
          expect(plugins?.status).toBe(expected.result.status === "error" ? "failed" : "completed");
        }
        expect(plugins?.detail).toBe(expected.detail);
        const pending = selectUpdateOwedSteps(await listUpdateRunsAsync({ limit: 3 }));
        expect(pending).toEqual(
          !expected.settles
            ? [
                expect.objectContaining({
                  id: "plugin-convergence",
                  runId: "partial" in expected ? run.runId : prior.runId,
                }),
              ]
            : [],
        );
        if (expected.result.status === "error") {
          expect(record?.origin.nextAction).toBeUndefined();
          expect(plugins?.failureFacts).toContainEqual(
            expect.objectContaining({ message: "Run `openclaw plugins update --all` to retry." }),
          );
        }
      } finally {
        await closeOpenClawStateDatabaseAsync();
        closeOpenClawStateDatabaseForTest();
      }
    });
  });
}
