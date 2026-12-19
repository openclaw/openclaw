import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { git, gitIdentity } from "../../agents/worktrees/git-fixture.test-support.js";
import * as packageMetadata from "../../infra/update-check-package-target.js";
import * as updateCheck from "../../infra/update-check.js";
import { prepareUpdateFailureReport } from "../../infra/update-failure-report-prepare.js";
import * as updateGlobal from "../../infra/update-global.js";
import * as ledger from "../../infra/update-run-ledger.js";
import type { UpdateRunResult } from "../../infra/update-runner-types.js";
import * as exec from "../../process/exec.js";
import { defaultRuntime } from "../../runtime.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { createCommandResult } from "../../test-utils/npm-spec-install-test-helpers.js";
import * as installationIdentity from "../../update/installation-identity.js";
import { expectGitMetadataPreview } from "../update-cli-invocation.test-support.js";
import * as shared from "./shared.js";
import { installFreshUpdateFixture, targetMetadata } from "./update-command-fresh.test-support.js";
import * as gitTarget from "./update-command-git.js";
import * as packageUpdate from "./update-command-package.js";
import * as commandRun from "./update-command-run.js";
import { resolveUpdateCommandTarget } from "./update-command-target.js";
import { updateCommand } from "./update-command.js";

vi.mock(import("../../version.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  VERSION: "2026.9.7",
}));

const { fixture } = installFreshUpdateFixture();

async function rejectUpdate(opts: Parameters<typeof updateCommand>[0], name?: string) {
  await expect(updateCommand({ json: true, restart: false, ...opts })).rejects.toMatchObject({
    code: 1,
    ...(name ? { name } : {}),
  });
  return vi.mocked(defaultRuntime.writeJson).mock.calls.at(-1)?.[0] as UpdateRunResult;
}

function expectContains(output: string, parts: readonly unknown[]) {
  for (const part of parts) {
    expect(output).toContain(part);
  }
}

const failureSteps = (fact: Record<string, unknown>) =>
  expect.arrayContaining([
    expect.objectContaining({ failureFacts: [expect.objectContaining(fact)] }),
  ]);

it.each(["2027.1.1-a.tgz", "2027.1.1-a.tar", "2027.1.1+a.TAR.GZ"])(
  "refuses archive-shaped registry version %s before inspecting a local package",
  async (version) => {
    const metadata = { ...targetMetadata, version };
    vi.mocked(updateCheck.resolveNpmChannelTag).mockResolvedValue({
      tag: "latest",
      version,
      metadata,
    });
    vi.mocked(packageMetadata.fetchNpmPackageTargetStatus).mockResolvedValue(metadata);
    const opts = { dryRun: true, json: true };
    const prepared = await commandRun.prepareUpdateCommand(opts);
    if (!prepared) {
      throw new Error("fixture preparation failed");
    }
    await expect(
      resolveUpdateCommandTarget(
        opts,
        { triageTarget: { root: fixture.root, env: process.env } },
        process.cwd(),
        prepared,
        { enter: vi.fn() },
        5000,
      ),
    ).rejects.toMatchObject({
      result: {
        reason: "target-metadata-preflight",
        steps: failureSteps({ code: "target-version-resolution" }),
      },
    });
    expect(packageMetadata.fetchNpmPackageTargetStatus).not.toHaveBeenCalled();
    expect(packageUpdate.stagePackageInstallUpdate).not.toHaveBeenCalled();
  },
);

it.each([
  { manager: "pnpm", name: "default", requests: ["latest"] },
  { manager: "npm", name: "tag", tag: "preview", requests: ["preview"] },
  {
    manager: "npm",
    name: "version-like tag",
    tag: "preview-2026.9.4",
    requests: ["preview-2026.9.4"],
  },
  {
    manager: "pnpm",
    name: "version-like tag",
    tag: "preview-2026.9.4",
    requests: ["preview-2026.9.4"],
  },
  { manager: "npm", name: "beta", channel: "beta", requests: ["beta", "latest"] },
  { manager: "pnpm", name: "beta fallback", channel: "beta", requests: ["beta", "latest"] },
  { manager: "npm", name: "numeric", tag: "2026.9.4", requests: ["2026.9.4"] },
  { manager: "npm", name: "loose exact", tag: "=v2026.9.4", requests: ["2026.9.4"] },
  { manager: "pnpm", name: "tarball", tag: "./candidate.tgz", requests: [] },
  { manager: "pnpm", name: "tarball", tag: "./candidate.tar", requests: [] },
  { manager: "pnpm", name: "moving override", requests: ["latest", "2026.9.4"] },
])("resolves $manager $name with paired metadata and bounded requests", async (entry) => {
  vi.mocked(shared.resolveTargetVersion).mockRestore();
  vi.mocked(updateCheck.resolveNpmChannelTag).mockRestore();
  vi.mocked(packageMetadata.fetchNpmPackageTargetStatus).mockRestore();
  const manager = entry.manager === "npm" ? "npm" : "pnpm";
  vi.mocked(shared.resolveGlobalManager).mockResolvedValue(manager);
  vi.mocked(updateGlobal.resolveGlobalInstallTarget).mockResolvedValue({
    manager,
    command: "/selected/npm",
    globalRoot: path.dirname(fixture.root),
    packageRoot: fixture.root,
    ...(manager === "npm"
      ? { npmOwner: { version: "11.10.0", lifecyclePolicy: "unflagged" as const } }
      : {}),
  });
  const env = { ...process.env, NPM_CONFIG_REGISTRY: "https://registry.example.test/" };
  const override = entry.name.includes("override");
  if (override) {
    vi.stubEnv("OPENCLAW_UPDATE_PACKAGE_SPEC", "openclaw@latest");
  }
  vi.mocked(updateGlobal.createGlobalInstallEnv).mockResolvedValue(env);
  const requests: string[] = [];
  const respond = (tag: string) => {
    requests.push(tag);
    const version =
      tag === "beta"
        ? entry.name === "beta fallback"
          ? "2026.9.3-beta.1"
          : "2026.9.5-beta.1"
        : /^\d/.test(tag)
          ? tag
          : "2026.9.4";
    return {
      version: override && requests.length > 1 ? "2026.9.6" : version,
      engines: { node: tag === "beta" ? ">=24.0.0" : ">=22.0.0" },
      openclaw: { schemaVersions: { state: tag === "beta" ? 18 : 17, agent: 19 } },
    };
  };
  const spawn = vi
    .spyOn(exec, "runCommandWithTimeout")
    .mockImplementation(async (argv, options) => {
      expect(argv.slice(0, 2)).toEqual(["/selected/npm", "view"]);
      expect(typeof options === "number" ? undefined : options.env?.NPM_CONFIG_REGISTRY).toBe(
        env.NPM_CONFIG_REGISTRY,
      );
      return createCommandResult({
        stdout: JSON.stringify(respond(argv[2]!.split("@").at(-1)!)),
      });
    });
  const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
    const url = new URL(input instanceof Request ? input.url : input);
    return Response.json(respond(url.pathname.split("/").at(-1)!));
  });
  vi.stubGlobal("fetch", fetch);
  try {
    const opts = { tag: entry.tag, channel: entry.channel, dryRun: true, json: true };
    const prepared = await commandRun.prepareUpdateCommand(opts);
    if (!prepared) {
      throw new Error("fixture preparation failed");
    }
    const pending = resolveUpdateCommandTarget(
      opts,
      { triageTarget: { root: fixture.root, env } },
      process.cwd(),
      {
        ...prepared,
        requestedChannel: entry.channel === "beta" ? "beta" : null,
      },
      { enter: vi.fn() },
      5000,
    );
    if (override) {
      await expect(pending).rejects.toMatchObject({
        result: { reason: "target-metadata-preflight" },
      });
    }
    const result = override ? undefined : await pending;
    expect(requests).toEqual(entry.requests);
    expect(spawn).toHaveBeenCalledTimes(manager === "npm" ? entry.requests.length : 0);
    expect(fetch).toHaveBeenCalledTimes(manager === "pnpm" ? entry.requests.length : 0);
    if (override) {
      expect(packageUpdate.stagePackageInstallUpdate).not.toHaveBeenCalled();
    } else if (entry.name === "tarball") {
      expect(result).toMatchObject({ targetVersion: null, packageInstallSpec: entry.tag });
    } else {
      const beta = entry.name === "beta";
      const version = beta ? "2026.9.5-beta.1" : "2026.9.4";
      expect(result).toMatchObject({
        targetVersion: version,
        packageInstallSpec: `openclaw@${version}`,
        packageRuntimeTarget: { version, nodeEngine: beta ? ">=24.0.0" : ">=22.0.0" },
        packageTargetSchemaVersions: { state: beta ? 18 : 17, agent: 19 },
      });
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

function readPrintedFailureResult() {
  expect(defaultRuntime.writeJson).toHaveBeenCalledOnce();
  const result = vi.mocked(defaultRuntime.writeJson).mock.calls[0]?.[0];
  if (!isRecord(result)) {
    throw new Error("The failed command did not print its result.");
  }
  return result;
}

it.each([
  { kind: "graph", edge: "cause" },
  { kind: "graph", edge: "aggregate" },
  { kind: "graph", edge: "suppressed" },
  { kind: "graph", edge: "structured" },
  { kind: "metadata", diagnosticWriteFails: false, metadata: null },
  { kind: "metadata", diagnosticWriteFails: true, metadata: null },
  { kind: "metadata", diagnosticWriteFails: false, metadata: "constructor" },
  { kind: "metadata", diagnosticWriteFails: false, metadata: "stack" },
  { kind: "metadata", diagnosticWriteFails: false, metadata: "message" },
] as const)("reports sanitized unexpected exceptions: %j", async (entry) => {
  openOpenClawStateDatabase();
  let error: Error;
  let privateValues: string[];
  if (entry.kind === "graph") {
    const detail =
      "Connection refused token=synthetic-nested-secret at /home/operator/private/npmrc on registry.private.example";
    const codedError = (message: string, code: string) =>
      Object.assign(new Error(message), { code });
    const leaf = Object.assign(
      new Error(detail, { cause: codedError("Socket closed", "ECONNRESET") }),
      {
        name: "PrivateLeafError",
        code: "PRIVATE_LEAF_CODE",
      },
    );
    const cause = {
      aggregate: () => new AggregateError([leaf], "Transport failed"),
      suppressed: () =>
        Object.assign(new Error("Transport failed"), {
          name: "SuppressedError",
          error: leaf,
          suppressed: codedError("Cleanup failed", "PRIVATE_CLEANUP_CODE"),
        }),
      structured: () => ({ message: "Transport failed", name: "PrivateObjectError", cause: leaf }),
      cause: () => new Error("Transport failed", { cause: leaf }),
    }[entry.edge]();
    Object.assign(cause, { code: "PRIVATE_NESTED_CODE" });
    error = Object.assign(new TypeError("Lookup failed", { cause }), {
      name: "PrivateRootError",
      code: "EACCES",
      error: "PRIVATE_NON_CAUSE",
      errors: ["PRIVATE_NON_AGGREGATE"],
      suppressed: "PRIVATE_NOT_SUPPRESSED",
    });
    privateValues = [
      "PRIVATE_",
      "PrivateLeafError",
      "PrivateObjectError",
      "PrivateRootError",
      "synthetic-nested-secret",
      "/home/operator",
      "registry.private.example",
    ];
  } else {
    const detail =
      "Target response was invalid for alice@example.com host=private-gateway on 10.20.30.40 registry.private.example token=synthetic-secret at '/home/operator/private/npmrc'";
    error = new TypeError(entry.diagnosticWriteFails ? "" : detail, { cause: new Error(detail) });
    error.name = "PrivateTenantError";
    error.stack = `${error.name}: ${error.message}\n    at lookup (/home/operator/node_modules/dependency/index.js:2:3)\n    at privatePlugin (/home/operator/private-project/src/private-plugin.ts:4:3)\n    at resolveTargetVersion (${path.resolve("src/cli/update-cli/shared.ts")}:101:9)`;
    if (entry.metadata) {
      Object.defineProperty(error, entry.metadata, {
        get() {
          throw new Error("exception metadata is unavailable");
        },
      });
    }
    if (entry.diagnosticWriteFails) {
      vi.spyOn(
        await import("../../infra/update-run-verification.js"),
        "recordUpdateRunVerificationRecord",
      ).mockImplementationOnce(() => {
        throw Object.assign(new Error("diagnostic ledger is read-only"), {
          code: "SQLITE_READONLY",
        });
      });
    }
    privateValues = [
      "synthetic-secret",
      "/home/operator",
      "registry.private.example",
      "alice",
      "private-gateway",
      "10.20.30.40",
      "private-plugin",
      "PrivateTenantError",
    ];
  }
  vi.spyOn(shared, "resolveTargetVersion").mockRejectedValueOnce(error);
  await rejectUpdate({ tag: "2026.9.2", dryRun: true }, "ExitError");
  const printed = readPrintedFailureResult();
  const message = entry.kind === "graph" ? "Lookup failed" : "Target response was invalid";
  expect(printed).toMatchObject({
    status: "error",
    reason: "update-failed",
    steps: failureSteps({
      ...(entry.kind === "graph"
        ? { code: "EACCES" }
        : {
            check: "target-resolution",
            errorName: entry.metadata === "constructor" ? "Error" : "TypeError",
          }),
      message: expect.stringContaining(message),
    }),
  });
  const recordedRun = ledger.listUpdateRuns()[0];
  expect(recordedRun).toBeDefined();
  const report = await prepareUpdateFailureReport(recordedRun!);
  if (entry.kind === "graph") {
    expectContains(report.body, ["EACCES", "ECONNRESET", "Connection refused"]);
    expect(report.body).not.toContain("Transport failed");
  } else {
    expectContains(report.body, [
      "Failed phase: target-resolution",
      "Update mode: package",
      "Update target: 2026.9.2",
      "Update action: cli",
      "Installation method: npm-global",
      entry.metadata === "constructor" ? "(Error)" : "TypeError",
      "[redacted-diagnostic]",
    ]);
    expect(report.body).not.toContain("Target response was invalid");
    if (!entry.metadata) {
      expect(report.body).toContain("src/cli/update-cli/shared.ts:101:9");
    }
    if (entry.diagnosticWriteFails) {
      expect(defaultRuntime.error).toHaveBeenCalledWith(
        expect.stringContaining("Update diagnostics could not be recorded"),
      );
    } else {
      expect(report.body).toContain("Rollback outcome: not needed");
    }
  }
  for (const output of [report.body, JSON.stringify(recordedRun), JSON.stringify(printed)]) {
    for (const privateText of privateValues) {
      expect(output).not.toContain(privateText);
    }
  }
});

it("previews unreadable Git target metadata with its reason and next step", async () => {
  execFileSync("git", ["init", "--quiet", "--initial-branch=main", fixture.root]);
  vi.mocked(commandRun.prepareUpdateCommand).mockRestore();
  vi.spyOn(shared, "resolveUpdateRoot").mockResolvedValue(fixture.root);

  await updateCommand({ dryRun: true, json: true, restart: false });

  expectGitMetadataPreview(vi.mocked(defaultRuntime.writeJson).mock.calls.at(-1)?.[0]);
  expect(fs.existsSync(fixture.databasePath)).toBe(false);
  expect(packageMetadata.fetchNpmPackageTargetStatus).not.toHaveBeenCalled();
  expect(packageUpdate.stagePackageInstallUpdate).not.toHaveBeenCalled();
});

it.each([
  { currentVersion: "2026.10.1", targetVersion: "2026.9.3", downgradeRisk: true },
  { noOwner: true, currentVersion: "2026.9.7", targetVersion: "2026.9.5", downgradeRisk: true },
  { currentVersion: null, targetVersion: "2026.9.3", downgradeRisk: null },
  { currentVersion: "2026.10.1", targetVersion: null, downgradeRisk: null },
])(
  "previews the pinned Git manifest against the serving version: $currentVersion → $targetVersion",
  async ({ noOwner, ...expected }) => {
    execFileSync("git", ["init", "--quiet", "--initial-branch=main", fixture.root]);
    vi.mocked(commandRun.prepareUpdateCommand).mockRestore();
    vi.spyOn(shared, "resolveUpdateRoot").mockResolvedValue(fixture.root);
    vi.spyOn(gitTarget, "inspectGitDryRunTargetSchemaVersions").mockResolvedValue({
      version: expected.targetVersion ?? undefined,
    });
    vi.spyOn(installationIdentity, "readGitPinInstallation").mockResolvedValue(
      noOwner ? undefined : { root: fixture.root, version: expected.currentVersion },
    );
    await updateCommand({ dryRun: true, json: true, tag: "v2026.8.2" });
    expect(vi.mocked(defaultRuntime.writeJson).mock.lastCall?.[0]).toMatchObject(expected);
  },
);

it.each(["stable", "beta"])("rejects --sha before looking up the %s package", async (channel) => {
  await git(fixture.root, "init", "-q", "-b", "operator");
  vi.mocked(commandRun.prepareUpdateCommand).mockRestore();
  vi.spyOn(shared, "resolveUpdateRoot").mockResolvedValue(fixture.root);
  await expect(
    updateCommand({ dryRun: true, json: true, channel, sha: "a".repeat(40) }),
  ).rejects.toThrow(`--sha cannot be used with --channel ${channel}`);
  expect(updateCheck.resolveNpmChannelTag).not.toHaveBeenCalled();
  expect(packageMetadata.fetchNpmPackageTargetStatus).not.toHaveBeenCalled();
});

it("previews local and dev-channel SHA downgrades against the serving release", async () => {
  await git(fixture.root, "init", "-q", "-b", "operator");
  await git(fixture.root, "add", "package.json");
  await git(fixture.root, ...gitIdentity, "commit", "-qm", "older release");
  const sha = await git(fixture.root, "rev-parse", "HEAD");
  const manifest = path.join(fixture.root, "package.json");
  fs.writeFileSync(manifest, JSON.stringify({ name: "openclaw", version: "2026.11.1" }));
  await git(fixture.root, ...gitIdentity, "commit", "-qam", "newer checkout");
  vi.mocked(commandRun.prepareUpdateCommand).mockRestore();
  vi.spyOn(shared, "resolveUpdateRoot").mockResolvedValue(fixture.root);
  vi.spyOn(installationIdentity, "readGitPinInstallation").mockResolvedValue({
    root: fixture.root,
    version: "2026.10.1",
  });
  for (const options of [{ restart: false }, { restart: true }]) {
    await updateCommand({ dryRun: true, json: true, sha, ...options });
    expect(vi.mocked(defaultRuntime.writeJson).mock.lastCall?.[0]).toMatchObject({
      currentVersion: "2026.10.1",
      targetVersion: "2026.9.3",
      downgradeRisk: true,
    });
  }
  await expect(
    updateCommand({ dryRun: true, json: true, restart: true, channel: "dev", sha }),
  ).rejects.toThrow("--sha needs a checkout that tracks an upstream branch");
  expect(fs.existsSync(fixture.databasePath)).toBe(false);
  await git(fixture.root, "remote", "add", "origin", "https://example.test/openclaw.git");
  await git(fixture.root, "update-ref", "refs/remotes/origin/main", "HEAD");
  await git(fixture.root, "branch", "--set-upstream-to=origin/main", "operator");
  await updateCommand({ dryRun: true, json: true, restart: true, channel: "dev", sha });
  expect(vi.mocked(defaultRuntime.writeJson).mock.lastCall?.[0]).toMatchObject({
    currentVersion: "2026.10.1",
    targetVersion: "2026.9.3",
    downgradeRisk: true,
  });
  expect(fs.existsSync(fixture.databasePath)).toBe(false);
  const opaqueOwner = new installationIdentity.UnverifiedForegroundUpdateOwnerError(123);
  vi.mocked(installationIdentity.readGitPinInstallation).mockRejectedValueOnce(opaqueOwner);
  await updateCommand({ dryRun: true, json: true, restart: true, channel: "dev", sha });
  expect(vi.mocked(defaultRuntime.writeJson).mock.lastCall?.[0]).toMatchObject({
    currentVersion: null,
    targetVersion: "2026.9.3",
    downgradeRisk: null,
  });
  await git(fixture.root, "tag", "v2026.9.3", sha);
  for (const restart of [false, true]) {
    vi.mocked(installationIdentity.readGitPinInstallation).mockRejectedValueOnce(opaqueOwner);
    await expect(
      updateCommand({ dryRun: true, json: true, restart, channel: "dev", tag: "2026.9.3" }),
    ).rejects.toBe(opaqueOwner);
  }
  const tree = await git(fixture.root, "rev-parse", `${sha}^{tree}`);
  await git(fixture.root, ...gitIdentity, "tag", "-a", "older", "-m", "release", sha);
  const tag = await git(fixture.root, "rev-parse", "refs/tags/older");
  for (const object of [tree, tag]) {
    await updateCommand({ dryRun: true, json: true, restart: false, sha: object });
    expect(vi.mocked(defaultRuntime.writeJson).mock.lastCall?.[0]).toMatchObject({
      targetVersion: null,
      failures: [{ reason: "target-metadata-preflight" }],
    });
  }
});

it("includes database schema and invalid config refusals in JSON dry-run failures", async () => {
  execFileSync("git", ["init", "--quiet", "--initial-branch=main", fixture.root]);
  vi.mocked(commandRun.prepareUpdateCommand).mockRestore();
  vi.spyOn(shared, "resolveUpdateRoot").mockResolvedValue(fixture.root);
  vi.spyOn(gitTarget, "inspectGitDryRunTargetSchemaVersions").mockResolvedValue({
    version: "2026.9.3",
    schemaVersions: { state: 1, agent: 1 },
  });
  openOpenClawStateDatabase();
  await updateCommand({ dryRun: true, json: true, restart: false, tag: "v2026.9.3" });
  expect(vi.mocked(defaultRuntime.writeJson).mock.lastCall?.[0]).toMatchObject({
    notes: expect.arrayContaining([expect.stringContaining("has schema")]),
    failures: [expect.objectContaining({ reason: "database-schema-preflight" })],
  });
  fs.mkdirSync(path.dirname(process.env.OPENCLAW_CONFIG_PATH!), { recursive: true });
  fs.writeFileSync(process.env.OPENCLAW_CONFIG_PATH!, "{");
  await updateCommand({ dryRun: true, json: true, restart: false, tag: "v2026.9.3" });
  expect(vi.mocked(defaultRuntime.writeJson).mock.lastCall?.[0]).toMatchObject({
    failures: [expect.objectContaining({ reason: "invalid-config" })],
  });
});
