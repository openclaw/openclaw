import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { invokeUpdateCli } from "../cli/update-cli-invocation.test-support.js";
import { resolveTargetVersion } from "../cli/update-cli/shared.js";
import { allowPackageRuntime } from "../cli/update-cli/update-command-fresh-preview.test-support.js";
import {
  installFreshUpdateFixture,
  targetMetadata,
} from "../cli/update-cli/update-command-fresh.test-support.js";
import { resolveLaunchAgentProgramArguments } from "../daemon/launchd-plist.js";
import * as taskFiles from "../daemon/schtasks-inspection-deadline.js";
import { readScheduledTaskCommand } from "../daemon/schtasks-layout.js";
import * as tasks from "../daemon/schtasks-state-probe.js";
import * as services from "../daemon/service.js";
import { createMockGatewayService } from "../daemon/service.test-helpers.js";
import { fetchNpmPackageTargetStatus } from "../infra/update-check-package-target.js";
import {
  nodeUpdateMetadata,
  writeNodeUpdateCandidate,
} from "../node-host/auto-update.test-support.js";
import { readNodeServiceRuntime } from "../node-host/service-runtime.js";
import { defaultRuntime } from "../runtime.js";
import { resolveTestNodeExecPath } from "../test-utils/node-process.js";
import { withMockedWindowsPlatform } from "../test-utils/vitest-spies.js";

const { fixture } = installFreshUpdateFixture();
const target = "2026.12.10";
const earlier = "2026.12.9-beta.1";
const newer = "2026.12.18-beta.3";

it.each([
  [earlier, newer, "current", "shared", target + " (package)"],
  [earlier, newer, "current.previous", "shared", target + " (package)"],
  [earlier, newer, "current", "different-schema", newer + " (managed)"],
  [earlier, newer, "current", "missing-schema", "unknown. The target package"],
  [earlier, newer, "current", "updating", "unknown"],
  [earlier, newer, "current", "relative", newer + " (managed)"],
  [earlier, target, "current", "shared", target + " (managed)"],
  [earlier, target, "current", "shared", target + " (managed)", "v" + target],
  [earlier, target, "current", "shared", null, "latest"],
  [newer, newer, "current", "home", newer + " (managed)"],
  [newer, newer, "current", "legacy", "unknown. The target package", "2026.9.2"],
  [earlier, target, "current", "relative-home", target + " (managed)"],
  [earlier, target, "current", "dotenv-home", target + " (managed)"],
  [earlier, null, "current", "wrapper", "unknown"],
  [earlier, null, "current", "no-executable", "unknown"],
  [earlier, newer, "current", "dotenv", newer + " (managed)"],
  [earlier, newer, "current", "dotenv-relative", newer + " (managed)"],
  [earlier, newer, "current", "dotenv-no-cwd", "unknown"],
  [earlier, earlier, "current", "relative", target + " (package)"],
  [earlier, newer, "current.previous", "relative", newer + " (managed)"],
  [earlier, newer, "current.saved", "home", target + " (package)"],
  [earlier, null, "current", "relative", target + " (package)"],
  [earlier, newer, "current", "unverified", "unknown"],
] as const)(
  "previews package %s with release %s at %s under %s service state (%#)",
  async (installed, selected, selector, context, expected, tag = target) => {
    allowPackageRuntime();
    if (tag === "latest") {
      vi.mocked(resolveTargetVersion).mockResolvedValue({ version: target });
    } else {
      vi.mocked(resolveTargetVersion).mockRestore();
    }
    const resolved = context === "legacy" ? tag : target;
    vi.mocked(fetchNpmPackageTargetStatus).mockResolvedValue({
      ...targetMetadata,
      version: resolved,
      nodeLauncherTransport: context === "legacy" ? undefined : "byte-pipe-v1",
      schemaVersions:
        context === "missing-schema"
          ? undefined
          : context === "different-schema" || context === "legacy"
            ? targetMetadata.schemaVersions
            : nodeUpdateMetadata.packageOpenClaw.schemaVersions,
    });
    await writeNodeUpdateCandidate(fixture.root, installed);
    const home = path.dirname(fixture.root);
    const relative = context === "relative" || context === "unverified";
    const environment: Record<string, string> = { HOME: home };
    if (relative) {
      environment.OPENCLAW_STATE_DIR = "service-state";
    }
    const shared = ["shared", "different-schema", "missing-schema", "updating"].includes(context);
    const dotenv = context.startsWith("dotenv");
    const relativeHome = context === "relative-home" || context === "dotenv-home";
    if (context === "relative-home") {
      environment.OPENCLAW_HOME = "service-home";
    }
    const state = path.join(
      home,
      relativeHome
        ? "service-home/.openclaw"
        : shared
          ? "profile"
          : relative || dotenv
            ? "service-state"
            : ".openclaw",
    );
    if (shared) {
      environment.OPENCLAW_STATE_DIR = state;
    }
    if (dotenv) {
      await fs.mkdir(path.join(home, ".openclaw"), { recursive: true });
      const redirect = context === "dotenv" ? state : "service-state";
      await fs.writeFile(
        path.join(home, ".openclaw", ".env"),
        relativeHome ? "OPENCLAW_HOME=service-home\n" : `OPENCLAW_STATE_DIR=${redirect}\n`,
      );
    }
    const runtime = path.join(state, "node-runtime");
    const link = path.join(runtime, selector);
    const release = path.join(runtime, "releases", "selected");
    if (selected) {
      const modules = process.platform === "win32" ? "node_modules" : "lib/node_modules";
      await writeNodeUpdateCandidate(path.join(release, modules, "openclaw"), selected);
      await fs.symlink(release, link, process.platform === "win32" ? "junction" : "dir");
    }
    if (context === "updating") {
      await fs.writeFile(path.join(runtime, "activation.lock"), String(process.pid));
    }
    const before = selected && (await fs.lstat(link));
    const plist = {
      Program:
        context === "wrapper"
          ? path.join(home, "wrapper")
          : context === "no-executable"
            ? null
            : undefined,
      ProgramArguments: [
        resolveTestNodeExecPath(),
        path.join(fixture.root, "openclaw.mjs"),
        "node",
        "run",
      ],
      EnvironmentVariables: environment,
      WorkingDirectory:
        relativeHome || ["home", "relative", "dotenv-relative"].includes(context)
          ? home
          : undefined,
    };
    vi.spyOn(services, "resolveGatewayService").mockImplementation((kind) =>
      createMockGatewayService({
        hasInstalledDefinition: async () => kind === "node",
        readCommand: async (_env, options) =>
          kind === "node"
            ? resolveLaunchAgentProgramArguments(plist, path.join(home, "node.plist"), options)
            : null,
      }),
    );
    const opts = { tag, dryRun: true };
    await invokeUpdateCli({ ...opts, json: true });
    const note = expect.stringContaining("Next node start: " + (expected ?? ""));
    expect(vi.mocked(defaultRuntime.writeJson).mock.lastCall?.[0]).toMatchObject({
      currentVersion: installed,
      targetVersion: resolved,
      downgradeRisk: installed === newer,
      notes: expected ? expect.arrayContaining([note]) : expect.not.arrayContaining([note]),
    });
    if (installed === newer || context === "shared" || dotenv) {
      const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => undefined);
      await invokeUpdateCli(opts);
      if (expected) {
        expect(log).toHaveBeenCalledWith(note);
      } else {
        expect(log).not.toHaveBeenCalledWith(note);
      }
    }
    if (before) {
      expect(await fs.realpath(link)).toBe(await fs.realpath(release));
      expect(await fs.lstat(link)).toMatchObject({ ino: before.ino, mtimeMs: before.mtimeMs });
      expect((await fs.readdir(runtime)).toSorted()).toEqual(
        context === "updating" ? ["activation.lock", selector, "releases"] : [selector, "releases"],
      );
    } else {
      await expect(fs.stat(runtime)).rejects.toMatchObject({ code: "ENOENT" });
    }
    await expect(fs.stat(fixture.databasePath)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it("resolves the Scheduled Task home before applying its argv profile", async () => {
  await writeNodeUpdateCandidate(fixture.root, earlier);
  const home = path.dirname(fixture.root);
  const registered = "C:/Services/Node/registered.cmd";
  vi.spyOn(tasks, "probeScheduledTaskState").mockImplementation((taskPath) => ({
    status: "found",
    state: 3,
    taskPath,
    actions: [{ type: 0, path: registered, arguments: "", workingDirectory: "" }],
  }));
  const entry = path.join(fixture.root, "openclaw.mjs");
  const node = resolveTestNodeExecPath();
  vi.spyOn(taskFiles, "readTaskFile").mockImplementation(async (file) =>
    [
      "@echo off",
      `set "openclaw_home=${file === registered ? "service-home" : "stale-home"}"`,
      `cd /d "${home}"`,
      `"${node}" "${entry}" --profile work node run`,
    ].join("\r\n"),
  );
  vi.spyOn(services, "resolveGatewayService").mockReturnValue(
    createMockGatewayService({ readCommand: readScheduledTaskCommand }),
  );
  const service = await withMockedWindowsPlatform(() =>
    readNodeServiceRuntime(fixture.root, { ...process.env, OPENCLAW_PROFILE: "work" }, target),
  );
  expect(service?.directory).toBe(
    path.join(await fs.realpath(home), "service-home", ".openclaw-work", "node-runtime"),
  );
});
