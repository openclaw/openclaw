import fs from "node:fs/promises";
import path from "node:path";
import { Command } from "commander";
import { expect, it, vi } from "vitest";
import { registerUpdateCli } from "../cli/update-cli.js";
import { resolveTargetVersion } from "../cli/update-cli/shared.js";
import { allowPackageRuntime } from "../cli/update-cli/update-command-fresh-preview.test-support.js";
import {
  installFreshUpdateFixture,
  targetMetadata,
} from "../cli/update-cli/update-command-fresh.test-support.js";
import * as services from "../daemon/service.js";
import { createMockGatewayService } from "../daemon/service.test-helpers.js";
import { fetchNpmPackageTargetStatus } from "../infra/update-check-package-target.js";
import { writeNodeUpdateCandidate } from "../node-host/auto-update.test-support.js";
import { defaultRuntime } from "../runtime.js";
import { resolveTestNodeExecPath } from "../test-utils/node-process.js";

const { fixture } = installFreshUpdateFixture();
const target = "2026.12.10";
const earlier = "2026.12.9-beta.1";
const newer = "2026.12.18-beta.3";

it.each([
  [earlier, newer, "current", "relative", newer + " (managed)"],
  [earlier, target, "current", "default", target + " (managed)"],
  [newer, newer, "current", "home", newer + " (managed)"],
  [earlier, earlier, "current", "relative", target + " (package)"],
  [earlier, newer, "current.previous", "relative", newer + " (managed)"],
  [earlier, newer, "current.saved", "home", target + " (package)"],
  [earlier, null, "current", "relative", target + " (package)"],
  [earlier, newer, "current", "unverified", "unknown"],
] as const)(
  "previews package %s with release %s at %s under %s service state",
  async (installed, selected, selector, context, expected) => {
    allowPackageRuntime();
    vi.mocked(resolveTargetVersion).mockResolvedValue({ version: target });
    vi.mocked(fetchNpmPackageTargetStatus).mockResolvedValue({
      ...targetMetadata,
      version: target,
    });
    await writeNodeUpdateCandidate(fixture.root, installed);
    const home = path.dirname(fixture.root);
    const relative = context === "relative" || context === "unverified";
    const environment: Record<string, string> = { HOME: home };
    if (relative) {
      environment.OPENCLAW_STATE_DIR = "service-state";
    }
    const runtime = path.join(home, relative ? "service-state" : ".openclaw", "node-runtime");
    const link = path.join(runtime, selector);
    const release = path.join(runtime, "releases", "selected");
    if (selected) {
      await writeNodeUpdateCandidate(path.join(release, "lib/node_modules/openclaw"), selected);
      await fs.symlink(release, link, process.platform === "win32" ? "junction" : "dir");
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
      workingDirectory: context === "home" || context === "relative" ? home : undefined,
    };
    vi.spyOn(services, "resolveGatewayService").mockImplementation((kind) =>
      createMockGatewayService({
        hasInstalledDefinition: async () => kind === "node",
        readCommand: async () => (kind === "node" ? command : null),
      }),
    );
    const program = new Command();
    registerUpdateCli(program);
    const args = ["update", "--dry-run", "--tag", target];
    await program.parseAsync([...args, "--json"], { from: "user" });
    const note = expect.stringContaining("Next node start: " + expected);
    expect(vi.mocked(defaultRuntime.writeJson).mock.lastCall?.[0]).toMatchObject({
      currentVersion: installed,
      targetVersion: target,
      downgradeRisk: installed === newer,
      notes: expect.arrayContaining([note]),
    });
    if (installed === newer || selected === target) {
      const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => undefined);
      await program.parseAsync(args, { from: "user" });
      expect(log).toHaveBeenCalledWith(note);
    }
    if (before) {
      expect(await fs.realpath(link)).toBe(await fs.realpath(release));
      expect(await fs.lstat(link)).toMatchObject({ ino: before.ino, mtimeMs: before.mtimeMs });
      expect((await fs.readdir(runtime)).toSorted()).toEqual([selector, "releases"]);
    } else {
      await expect(fs.stat(runtime)).rejects.toMatchObject({ code: "ENOENT" });
    }
    await expect(fs.stat(fixture.databasePath)).rejects.toMatchObject({ code: "ENOENT" });
  },
);
