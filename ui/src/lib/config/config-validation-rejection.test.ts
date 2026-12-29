// @vitest-environment node

import fs from "node:fs/promises";
import path from "node:path";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import {
  assertIncludeGraphStillMatchesSnapshot,
  writeRootBoundJsonFile,
} from "../../../../src/config/mutate.include-io.js";
import { ConfigMutationConflictError } from "../../../../src/config/mutation-conflict.js";
import type { ConfigFileSnapshot } from "../../../../src/config/types.js";
import { respondConfigMutationConflict } from "../../../../src/gateway/server-methods/config-write-snapshot.js";
import { withTestDir } from "../../../../src/test-helpers/temp-dir.js";
import { createDeferred as deferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import { gatewayRequestError } from "../../test-helpers/gateway-errors.test-support.ts";
import { configSecretFields } from "./config-secret-fields.ts";
import {
  expectFeedback,
  configServerTransport,
  loadedConfig,
} from "./config-suite.test-support.ts";
import { createConfigServerMock } from "./config-test-harness.ts";

const issues = [{ path: "count", message: "Expected number, received string" }];
const rejectionMessage = "invalid config: count: Expected number, received string";
const persisted = { issues, persistedConfig: { config: { count: 2 }, hash: "hash-2" } };
const partial = { issues, publication: "partial", rollbackStatus: "restored" };
const complete = { issues, publication: "complete", rollbackStatus: "unknown" };
beforeEach(() => vi.useFakeTimers());

async function validationError(
  overrides: ConstructorParameters<typeof GatewayRequestError>[0] = {
    code: "INVALID_REQUEST",
    message: rejectionMessage,
    details: { issues },
  },
) {
  const transport = configServerTransport(
    async () => ({ ok: false, error: overrides }),
    () => "validation-rejection",
  );
  transport.start();
  const error = await transport.request("config.set").catch((rejection: unknown) => rejection);
  transport.stop();
  expect(error).toBeInstanceOf(GatewayRequestError);
  return error;
}

async function validationEditor(
  failure = validationError,
  intercept: (method: string) => Promise<unknown> | undefined = () => undefined,
  methods = ["config.set"],
) {
  const server = createConfigServerMock();
  const writes = { rejected: true };
  const request = vi.fn(async (method: string, params?: unknown) => {
    const result = intercept(method);
    if (result) {
      return result;
    }
    if (methods.includes(method) && writes.rejected) {
      throw await failure();
    }
    return server.request(method === "config.patch" ? "config.set" : method, params);
  });
  return { ...(await loadedConfig(request, true)), server, writes };
}

it("keeps a field flush's validation rejection in Settings feedback", async () => {
  const { runtimeConfig, state } = await validationEditor();
  const report = vi.fn(() => true);
  runtimeConfig.patchForm(["count"], "invalid");
  await expect(runtimeConfig.flushFormChanges(report)).resolves.toBe(false);
  expect(report).toHaveBeenCalledExactlyOnceWith("rejected");
  expectFeedback(state, "rejected", expect.stringContaining("count: Expected number"));
  expect(state.configForm).toEqual({ count: "invalid" });
});

it.each([
  ["typed conflict", "another writer owns this path", { code: "CONFIG_MUTATION_CONFLICT" }],
  ["legacy conflict", "config changed since last load; re-run config.get and retry", {}],
  ["validation rejection", rejectionMessage, { issues }],
] as const)(
  "keeps an accepted write with contradictory %s details in outcome recovery",
  async (_label, message, details) => {
    const { runtimeConfig, state } = await validationEditor(() =>
      validationError({
        code: "INVALID_REQUEST",
        message,
        details: { ...details, mutationAccepted: true },
      }),
    );
    const report = vi.fn(() => true);
    runtimeConfig.patchForm(["count"], 2);
    await expect(runtimeConfig.flushFormChanges(report)).resolves.toBe(false);
    expect(report).toHaveBeenCalledExactlyOnceWith("unconfirmed");
    expect(state.configAutoSaveStatus).toBe("unconfirmed");
    expect(state.configForm).toEqual({ count: 2 });
    expect(state.configFormDirty).toBe(true);
  },
);

it.each(["save", "apply", "patch"] as const)(
  "%s retains rejected settings and accepts a correction on the unchanged revision",
  async (operation) => {
    const { runtimeConfig, state, server, writes } = await validationEditor(
      validationError,
      undefined,
      ["config.set", "config.apply", "config.patch"],
    );
    const original = state.configSnapshot;
    if (operation !== "patch") {
      runtimeConfig.patchForm(["count"], "invalid");
    }
    const onValidationRejected = vi.fn();
    const submit = () =>
      operation === "patch"
        ? runtimeConfig.patch({
            raw: { count: writes.rejected ? "invalid" : 2 },
            note: "change count",
            onValidationRejected,
          })
        : runtimeConfig[operation]();

    await expect(submit()).resolves.toBe(false);
    expect(onValidationRejected).toHaveBeenCalledTimes(operation === "patch" ? 1 : 0);
    expectFeedback(state, "rejected", expect.stringContaining("count: Expected number"));
    expect(state.configSnapshot).toEqual(original);
    expect(state.configForm).toEqual({
      count: operation === "patch" ? 1 : "invalid",
    });
    expect(state.configRecoveryError).toBeNull();

    writes.rejected = false;
    if (operation !== "patch") {
      runtimeConfig.patchForm(["count"], 2);
      expect(state.lastError).toBeNull();
    }
    await expect(submit()).resolves.toBe(true);
    expect(onValidationRejected).toHaveBeenCalledTimes(operation === "patch" ? 1 : 0);
    expect(server.submissions).toEqual([
      {
        method: operation === "apply" ? "config.apply" : "config.set",
        raw: expect.any(String),
        baseHash: "hash-1",
      },
    ]);
    expect(state.configForm).toEqual({ count: 2 });
    expect(state).toMatchObject({ configFormDirty: false, lastError: null });
  },
);

it.each([
  new Error("connection closed after dispatch"),
  gatewayRequestError("INVALID_REQUEST", rejectionMessage, { details: { issues } }),
])("does not report an unconfirmed patch failure as a validation rejection", async (error) => {
  const { runtimeConfig } = await validationEditor(async () => error, undefined, ["config.patch"]);
  const onValidationRejected = vi.fn();
  await expect(
    runtimeConfig.patch({ raw: { count: 2 }, note: "change count", onValidationRejected }),
  ).resolves.toBe(false);
  expect(onValidationRejected).not.toHaveBeenCalled();
});

it.each(["unchanged", "saved"] as const)(
  "preserves current %s draft feedback when opening the saved file succeeds",
  async (outcome) => {
    const opened = deferred<{ ok: boolean }>();
    const { runtimeConfig, state, server, writes } = await validationEditor(
      validationError,
      (method) => (method === "config.openFile" ? opened.promise : undefined),
    );
    runtimeConfig.setRaw('{"count":"invalid"}');
    await expect(runtimeConfig.save()).resolves.toBe(false);
    let opening: Promise<void> | undefined;
    try {
      expect(state.lastError).toContain("Expected number");
      opening = runtimeConfig.openFile();
      expectFeedback(state, "rejected", expect.stringContaining("Expected number"));

      if (outcome !== "unchanged") {
        writes.rejected = false;
        runtimeConfig.setRaw('{"count":2}');
        await expect(runtimeConfig.save()).resolves.toBe(true);
      }
      opened.resolve({ ok: true });
      await opening;

      expect(state.configAutoSaveStatus).toBe(outcome === "unchanged" ? "rejected" : "saved");
      if (outcome === "unchanged") {
        expect(state).toMatchObject({
          lastError: expect.stringContaining("Expected number"),
          configRaw: '{"count":"invalid"}',
        });
      } else {
        expect(state.lastError).toBeNull();
        expect(JSON.parse(state.configRaw)).toEqual({ count: 2 });
      }
      expect(state.configFormDirty).toBe(outcome !== "saved");
      expect(server.submissions).toHaveLength(outcome === "saved" ? 1 : 0);
      expect(state.configSnapshot?.hash).toBe(outcome === "saved" ? "hash-2" : "hash-1");
    } finally {
      opened.resolve({ ok: true });
      await opening;
    }
  },
);

it.each([
  ["permission", "FORBIDDEN", "permission denied", { issues }, "error"],
  ["conflict", "INVALID_REQUEST", "config changed since last load", { issues }, "conflict"],
  [
    "typed conflict",
    "INVALID_REQUEST",
    "another writer owns this path",
    { code: "CONFIG_MUTATION_CONFLICT", mutationAccepted: false },
    "conflict",
    false,
    true,
  ],
  [
    "unrelated diagnostic",
    "UNAVAILABLE",
    "cannot check: config changed since last load",
    undefined,
    "error",
  ],
  [
    "typed non-conflict",
    "INVALID_REQUEST",
    "config changed since last load",
    { code: "OTHER_FAILURE" },
    "error",
  ],
  [
    "legacy include conflict",
    "INVALID_REQUEST",
    "included config changed since last load; re-run config.get and retry",
    undefined,
    "conflict",
  ],
  [
    "terminal typed conflict",
    "INVALID_REQUEST",
    "target changed",
    { code: "CONFIG_MUTATION_CONFLICT" },
    "error",
    false,
    false,
  ],
  ["request shape", "INVALID_REQUEST", "raw required", undefined, "error"],
  ["malformed issues", "INVALID_REQUEST", "invalid config", { issues: [{}] }, "error"],
  ["transport", "UNAVAILABLE", "connection closed", { issues }, "error"],
  ["partial publication", "INVALID_REQUEST", "publication failed", partial, "error"],
  ["complete publication", "INVALID_REQUEST", "publication failed", complete, "error"],
  ["persisted write", "INVALID_REQUEST", "runtime apply failed", persisted, "error"],
  ["uncertain retry", "INVALID_REQUEST", rejectionMessage, { issues }, "error", true],
] as const)(
  "keeps %s failures out of the validation notice",
  async (
    _label,
    code,
    message,
    details,
    status,
    previousUncertain?: boolean,
    retryable?: boolean,
  ) => {
    let writes = 0;
    const { runtimeConfig, state } = await validationEditor(async () => {
      if (previousUncertain && ++writes === 1) {
        throw new Error("connection closed after dispatch");
      }
      return validationError({ code, message, details, retryable });
    });
    runtimeConfig.patchForm(["count"], 2);
    await expect(runtimeConfig.save()).resolves.toBe(false);
    if (previousUncertain) {
      await expect(runtimeConfig.retry()).resolves.toBe(false);
      await runtimeConfig.waitForPendingWrites();
      expect(state).toMatchObject({
        lastError: expect.stringContaining("couldn’t confirm the last settings change"),
        configFormDirty: true,
      });
    }
    expect(state.configAutoSaveStatus).toBe(status);
  },
);

it.each(["refresh", "ensureSchemaLoaded", "openFile"] as const)(
  "replaces a validation notice when a later %s fails",
  async (operation) => {
    let failedRead = false;
    const { runtimeConfig, state } = await validationEditor(validationError, (method) =>
      failedRead && method !== "config.set"
        ? Promise.reject(new Error("connection closed"))
        : undefined,
    );
    runtimeConfig.patchForm(["count"], "invalid");
    await expect(runtimeConfig.save()).resolves.toBe(false);
    expect(state.configAutoSaveStatus).toBe("rejected");
    await runtimeConfig.refresh({ background: true });
    expect(state.lastError).toContain("Expected number");
    await runtimeConfig.refresh();
    expectFeedback(state, "rejected", expect.stringContaining("Expected number"));
    failedRead = true;
    await runtimeConfig[operation]();
    expectFeedback(state, "error", "connection closed");
  },
);

it.each([
  ["INVALID_REQUEST", "Token format is invalid"],
  ["FORBIDDEN", "Administrator access required"],
])("preserves credential refusal guidance for %s", async (code, message) => {
  const { runtimeConfig } = await validationEditor(
    () => validationError({ code, message }),
    undefined,
    ["config.patch"],
  );
  const fields = configSecretFields({
    runtimeConfig,
    gateway: { connectionRevision: 1, snapshot: { phase: "connected" } },
    router: {
      getState: () => ({ location: { pathname: "/settings/advanced", search: "" }, matches: [] }),
      subscribe: () => () => undefined,
    },
  } as unknown as Parameters<typeof configSecretFields>[0]);
  await expect(fields.save(["gateway", "auth", "token"], "synthetic-token")).resolves.toEqual({
    ok: false,
    error: message,
  });
});

it.each([
  ["terminal target", "included config target changed", false],
  ["early stale revision", "config changed since last load", true],
  ["root preparation", "config changed while preparing include write", true],
] as const)(
  "does not resubmit a secret after a %s conflict",
  async (_label, message, retryable) => {
    let patches = 0;
    const { runtimeConfig } = await validationEditor(
      () => {
        patches++;
        return validationError({
          code: "INVALID_REQUEST",
          message,
          details: { code: "CONFIG_MUTATION_CONFLICT", mutationAccepted: false },
          retryable,
        });
      },
      undefined,
      ["config.patch"],
    );
    const context = {
      runtimeConfig,
      gateway: { connectionRevision: 1, snapshot: { phase: "connected" } },
      router: {
        getState: () => ({ location: { pathname: "/settings/advanced", search: "" }, matches: [] }),
        subscribe: () => () => undefined,
      },
    };
    const fields = configSecretFields(
      context as unknown as Parameters<typeof configSecretFields>[0],
    );
    await expect(
      fields.save(["gateway", "auth", "token"], "synthetic-token"),
    ).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining("configForm.secretSaveReview"),
    });
    expect(patches).toBe(1);
  },
);

it.each(["target", "contents", "root preparation"] as const)(
  "requires an explicit save after an include conflict (%s)",
  async (conflict) => {
    const targetChanged = conflict === "target";
    await withTestDir({ prefix: "config-secret-target-" }, async (dir) => {
      const configPath = path.join(dir, "openclaw.json");
      const original = path.join(dir, "original.json");
      const replacement = path.join(dir, "replacement.json");
      const includePath = path.join(dir, "include.json");
      const before = JSON.stringify({ token: "existing" });
      await fs.writeFile(configPath, "{}");
      await fs.writeFile(original, before);
      await fs.writeFile(replacement, before);
      await fs.symlink(targetChanged ? replacement : original, includePath);
      let patches = 0;
      let reads = 0;
      const snapshots = new Map<string, { target: string; raw: string }>();
      const submissions: Array<{ baseHash: string; raw: string }> = [];
      let config = { gateway: { auth: { token: "existing" } } };
      const transport = configServerTransport(
        async ({ method, params }) => {
          if (method === "config.get") {
            const hash = `revision-${++reads}`;
            snapshots.set(hash, {
              target: reads === 1 ? original : await fs.realpath(includePath),
              raw: reads === 1 ? "stale contents" : await fs.readFile(includePath, "utf8"),
            });
            return { ok: true, payload: { config, hash, valid: true } };
          }
          if (method !== "config.patch") {
            return { ok: true, payload: {} };
          }
          const submission = params as { baseHash: string; raw: string };
          submissions.push(submission);
          expect(submission.baseHash).toBe(`revision-${reads}`);
          const boundSnapshot = snapshots.get(submission.baseHash);
          expect(boundSnapshot).toBeDefined();
          if (!boundSnapshot) {
            throw new Error("Unknown submitted config revision");
          }
          const patch = JSON.parse(submission.raw) as { gateway: { auth: { token: string } } };
          expect(patch).toEqual({ gateway: { auth: { token: "synthetic-token" } } });
          patches++;
          try {
            if (patches === 1 && conflict === "root preparation") {
              const snapshot: ConfigFileSnapshot = {
                path: configPath,
                exists: true,
                raw: "stale root",
                parsed: {},
                sourceConfig: {},
                resolved: {},
                runtimeConfig: {},
                config: {},
                valid: true,
                issues: [],
                warnings: [],
                legacyIssues: [],
              };
              await assertIncludeGraphStillMatchesSnapshot({
                snapshot,
                writeOptions: undefined,
                includePath,
                includeHash: "stale",
              });
            }
            await writeRootBoundJsonFile({
              env: {},
              databaseAccess: "none",
              configPath,
              includePath,
              allowedRoots: [],
              expectedTargetPath: boundSnapshot.target,
              value: { token: patch.gateway.auth.token },
              expectedRaw: boundSnapshot.raw,
              includeGraph: { hashes: {}, targets: {} },
              skipBackup: true,
              skipOutputLogs: true,
              assertIncludeGraphForWrite: async () => undefined,
              assertConfigPathForWrite: () => undefined,
              assertOwnerForRollback: () => undefined,
            });
            config = { gateway: { auth: { token: "synthetic-token" } } };
            return { ok: true, payload: { config, hash: `revision-${patches}` } };
          } catch (error) {
            if (!(error instanceof ConfigMutationConflictError)) {
              throw error;
            }
            let response: ConstructorParameters<typeof GatewayRequestError>[0] = {};
            respondConfigMutationConflict((_ok, _payload, failure) => {
              response = failure ?? {};
            }, error);
            return { ok: false, error: response };
          }
        },
        () => `include-${++requestId}`,
      );
      let requestId = 0;
      transport.start();
      onTestFinished(() => transport.stop());
      const { runtimeConfig } = await loadedConfig((method, params) =>
        transport.request(method, params),
      );
      const fields = configSecretFields({
        runtimeConfig,
        gateway: { connectionRevision: 1, snapshot: { phase: "connected" } },
        router: {
          getState: () => ({
            location: { pathname: "/settings/advanced", search: "" },
            matches: [],
          }),
          subscribe: () => () => undefined,
        },
      } as unknown as Parameters<typeof configSecretFields>[0]);
      await expect(
        fields.save(["gateway", "auth", "token"], "synthetic-token"),
      ).resolves.toMatchObject({ ok: false });
      expect(patches).toBe(1);
      expect(await fs.readFile(original, "utf8")).toBe(before);
      expect(await fs.readFile(replacement, "utf8")).toBe(before);
      await runtimeConfig.refresh({ background: true });
      await expect(fields.save(["gateway", "auth", "token"], "synthetic-token")).resolves.toEqual({
        ok: true,
      });
      expect(patches).toBe(2);
      expect(submissions[0]?.baseHash).not.toBe(submissions[1]?.baseHash);
      expect(JSON.parse(await fs.readFile(targetChanged ? replacement : original, "utf8"))).toEqual(
        { token: "synthetic-token" },
      );
      expect(await fs.readFile(targetChanged ? original : replacement, "utf8")).toBe(before);
    });
  },
);
