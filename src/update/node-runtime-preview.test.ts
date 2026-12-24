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
import * as services from "../daemon/service.js";
import { createMockGatewayService } from "../daemon/service.test-helpers.js";
import { fetchNpmPackageTargetStatus } from "../infra/update-check-package-target.js";
import {
  nodeUpdateMetadata,
  writeNodeUpdateCandidate,
} from "../node-host/auto-update.test-support.js";
import { defaultRuntime } from "../runtime.js";
import { resolveTestNodeExecPath } from "../test-utils/node-process.js";

const { fixture } = installFreshUpdateFixture();
const target = "2026.12.10";
const earlier = "2026.12.9-beta.1";
const newer = "2026.12.18-beta.3";

it.each([
  [earlier, newer, "current", "shared", target + " (package)"],
  [earlier, newer, "current.previous", "shared", target + " (package)"],
  [earlier, newer, "current", "different-schema", newer + " (managed)"],
  [earlier, newer, "current", "updating", "unknown"],
  [earlier, newer, "current", "relative", newer + " (managed)"],
  [earlier, target, "current", "shared", target + " (managed)"],
  [earlier, target, "current", "shared", target + " (managed)", "v" + target],
  [earlier, target, "current", "shared", null, "latest"],
  [newer, newer, "current", "home", newer + " (managed)"],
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
    vi.mocked(fetchNpmPackageTargetStatus).mockResolvedValue({
      ...targetMetadata,
      version: target,
      schemaVersions:
        context === "different-schema"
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
    const shared = context === "shared" || context === "different-schema" || context === "updating";
    const dotenv = context.startsWith("dotenv");
    const state = path.join(
      home,
      shared ? "profile" : relative || dotenv ? "service-state" : ".openclaw",
    );
    if (shared) {
      environment.OPENCLAW_STATE_DIR = state;
    }
    if (dotenv) {
      await fs.mkdir(path.join(home, ".openclaw"), { recursive: true });
      const redirect = context === "dotenv" ? state : "service-state";
      await fs.writeFile(path.join(home, ".openclaw", ".env"), `OPENCLAW_STATE_DIR=${redirect}\n`);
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
    const command = {
      programArguments: [
        resolveTestNodeExecPath(),
        path.join(fixture.root, "openclaw.mjs"),
        "node",
        "run",
      ],
      environment,
      workingDirectory: ["home", "relative", "dotenv-relative"].includes(context)
        ? home
        : undefined,
    };
    vi.spyOn(services, "resolveGatewayService").mockImplementation((kind) =>
      createMockGatewayService({
        hasInstalledDefinition: async () => kind === "node",
        readCommand: async () => (kind === "node" ? command : null),
      }),
    );
    const opts = { tag, dryRun: true };
    await invokeUpdateCli({ ...opts, json: true });
    const note = expect.stringContaining("Next node start: " + (expected ?? ""));
    expect(vi.mocked(defaultRuntime.writeJson).mock.lastCall?.[0]).toMatchObject({
      currentVersion: installed,
      targetVersion: target,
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
