import fs from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import * as runtimePaths from "../../daemon/runtime-paths.js";
import { withDaemonRuntimePinMigration } from "../../daemon/runtime-pin-state.js";
import { quoteCliArg } from "../quote-cli-arg.js";
import { runtimeFixture } from "./update-command-fixtures.test-support.js";
import { installFreshUpdateFixture } from "./update-command-fresh.test-support.js";
import { resolvePackageRuntimePreflight } from "./update-command-runtime-preflight.js";
import { stubNodeRuntime } from "./update-command-runtime-recovery.test-support.js";

const { fixture } = installFreshUpdateFixture();
const engine = ">=24.22.1 <25 || >=26.12.1";

it.skipIf(process.platform === "win32").each([true, false])(
  "never executes a relative PATH Node, including diagnostics (restart=%s)",
  async (restart) => {
    const current = stubNodeRuntime();
    vi.spyOn(process, "versions", "get").mockReturnValue({ ...current.versions, node: "26.8.2" });
    const workspace = path.join(path.dirname(fixture.root), "workspace");
    const marker = path.join(workspace, "executed");
    const serviceNode = path.join(path.dirname(fixture.root), "service-node", "node");
    fs.mkdirSync(path.join(workspace, "bin"), { recursive: true });
    fs.mkdirSync(path.dirname(serviceNode), { recursive: true });
    fs.writeFileSync(serviceNode, "fixture", { mode: 0o755 });
    fs.writeFileSync(
      path.join(workspace, "bin/node"),
      `#!/bin/sh\n: > ${quoteCliArg(marker)}\nexit 1\n`,
      { mode: 0o755 },
    );
    const probe = runtimePaths.resolveNodeRuntimeInfo;
    vi.spyOn(runtimePaths, "resolveNodeRuntimeInfo").mockImplementation((executable, ...args) =>
      executable === serviceNode || executable === current.execPath
        ? Promise.resolve(runtimeFixture("26.8.2", "3.53.0"))
        : probe(executable, ...args),
    );
    const result = await resolvePackageRuntimePreflight({
      engineOnly: true,
      target: { version: "2026.10.9", nodeEngine: engine },
      nodeRunner: serviceNode,
      shouldRestart: restart,
      runtimeRecovery: {
        env: {
          HOME: path.dirname(fixture.root),
          PATH: `${path.relative(process.cwd(), path.join(workspace, "bin"))}${path.delimiter}${path.dirname(current.execPath)}`,
        },
      },
      service: {
        running: true,
        serviceUpdateVerdict: {
          kind: "owned",
          root: fixture.root,
          fingerprint: "fixture",
          refreshDefinition: true,
        },
      },
    });
    expect(result.ok).toBe(false);
    expect(fs.existsSync(marker)).toBe(false);
  },
);

it
  .skipIf(process.platform === "win32")
  .each([
    "active",
    "unknown pin",
    "preview",
    "disabled",
    "read-only",
    "unavailable",
    "incompatible",
  ] as const)(
  "prefers an active private patch only for a refreshable service (%s)",
  async (scenario) => {
    const home = fs.realpathSync(path.dirname(fixture.root));
    const serviceEnv = { HOME: home, OPENCLAW_STATE_DIR: path.join(home, "state") };
    if (scenario !== "unknown pin") {
      await withDaemonRuntimePinMigration(serviceEnv, () => {});
    }
    const tools = path.join(home, ".openclaw", "tools");
    const old = path.join(tools, "node-v26.15.0/bin/node");
    const current = path.join(tools, "node-v26.15.1/bin/node");
    for (const executable of [old, current]) {
      fs.mkdirSync(path.dirname(executable), { recursive: true });
      fs.writeFileSync(executable, "", { mode: 0o700 });
    }
    if (scenario !== "unavailable") {
      fs.symlinkSync("node-v26.15.1", path.join(tools, "node"));
    }
    const runtime = stubNodeRuntime();
    vi.spyOn(process, "execPath", "get").mockReturnValue(current);
    vi.spyOn(process, "versions", "get").mockReturnValue({ ...runtime.versions, node: "26.15.1" });
    vi.spyOn(runtimePaths, "resolveNodeRuntimeInfo").mockImplementation(async (file) =>
      runtimeFixture(file === old ? "26.15.0" : "26.15.1", "3.53.0"),
    );
    const result = await resolvePackageRuntimePreflight({
      nodeRunner: old,
      fallbackNodeRunner: current,
      engineOnly: scenario === "preview",
      target: {
        version: "2026.12.15",
        nodeEngine: scenario === "incompatible" ? "26.15.0" : engine,
      },
      shouldRestart: scenario !== "disabled",
      service: {
        running: true,
        serviceNodeRunner: old,
        serviceMutationAllowed: scenario !== "read-only",
        serviceEnv,
        serviceUpdateVerdict: {
          kind: "owned",
          root: fixture.root,
          fingerprint: "fixture",
          refreshDefinition: true,
        },
      },
    });
    expect(result).toMatchObject({
      ok: true,
      value:
        scenario === "active"
          ? { nodeRunner: current, replacedNodeRunner: old, activationRuntime: { path: current } }
          : { nodeRunner: old, nodeSecurityWarning: expect.stringContaining("CVE-2026-143945") },
    });
  },
);
