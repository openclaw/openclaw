import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { resolveLiveManagedGatewayDistFence } from "../../scripts/lib/live-gateway-dist-fence.mts";
import * as inventory from "../../src/daemon/inspect.js";
import * as launchdExec from "../../src/daemon/launchd-exec.js";
import * as bindings from "../../src/daemon/managed-gateway-bindings.js";
import { withMockedPlatform } from "../../src/test-utils/vitest-spies.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.restoreAllMocks());

it.each(["discovery", "bindings"] as const)(
  "keeps a measured Windows %s failure closed and private",
  async (stage) => {
    const unsafe = "synthetic-private-owner-command";
    const listed = vi.spyOn(inventory, "listManagedOpenClawGatewayServices").mockResolvedValue({
      services: [],
      errors:
        stage === "discovery"
          ? [
              { source: unsafe, message: "Scheduled Task action could not be inspected." },
              { source: unsafe, message: unsafe },
            ]
          : [],
    });
    const state = vi
      .spyOn(bindings, "readManagedGatewayBindingState")
      .mockRejectedValue(Object.assign(new Error(unsafe), { code: "EPERM" }));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await withMockedPlatform("win32", () =>
      resolveLiveManagedGatewayDistFence(tempDirs.make("gateway-fence-proof-"), {
        env: {},
        requireVerified: true,
      }),
    );
    expect(result).toMatchObject({
      refuse: true,
      message: expect.stringContaining("Cannot verify"),
    });
    expect(listed).toHaveBeenCalledTimes(1);
    expect(state).toHaveBeenCalledTimes(stage === "discovery" ? 0 : 1);
    const matching = log.mock.calls.filter(([tag]) => tag === "[windows-gateway-fence]");
    expect(matching).toHaveLength(1);
    const receipt = String(matching[0]![1]);
    expect(receipt).not.toContain(unsafe);
    expect(JSON.parse(receipt)).toMatchObject({
      stage,
      inventoryMs: expect.any(Number),
      elapsedMs: expect.any(Number),
      counts:
        stage === "discovery"
          ? { "inventory-errors": 2, "inventory-task-action": 1, "inventory-other": 1 }
          : {
              "inventory-errors": 0,
              "scope-invoking": 1,
              "read-state-exception": 1,
              "exception-EPERM": 1,
            },
    });
  },
);

it.each([
  { defaultState: "absent", overlap: false, refuse: false },
  { defaultState: "unreadable", overlap: false, refuse: true },
  { defaultState: "absent", overlap: true, refuse: true },
])(
  "checks native absence before building: default=$defaultState siblingOverlap=$overlap",
  async ({ defaultState, overlap, refuse }) => {
    const directory = tempDirs.make("openclaw-fence-native-absence-");
    const checkout = path.join(directory, "checkout");
    const other = path.join(directory, "other");
    const home = path.join(directory, "home");
    for (const root of [checkout, other]) {
      await fs.mkdir(path.join(root, "dist"), { recursive: true });
      await fs.writeFile(path.join(root, "package.json"), '{"name":"openclaw"}\n');
      await fs.writeFile(path.join(root, "dist", "index.js"), "// synthetic Gateway\n");
    }
    const label = "org.example.fence-sibling";
    const plist = path.join(home, "Library", "LaunchAgents", `${label}.plist`);
    vi.spyOn(inventory, "listManagedOpenClawGatewayServices").mockResolvedValue({
      services: [
        { platform: "darwin", scope: "user", label, detail: `plist: ${plist}`, sourcePath: plist },
      ],
      errors: [],
    });
    const native = vi.spyOn(launchdExec, "execLaunchctl").mockImplementation(async (args) => {
      const target = args[1] ?? "";
      if (!target.endsWith(`/${label}`)) {
        return {
          code: 113,
          termination: "exit",
          stdout: "",
          stderr: defaultState === "absent" ? "Could not find service" : "Operation not permitted",
        };
      }
      return {
        code: 0,
        termination: "exit",
        stderr: "",
        stdout: [
          `${target} = {`,
          `\tpath = ${plist}`,
          `\tprogram = ${process.execPath}`,
          "\targuments = {",
          `\t\t${process.execPath}`,
          `\t\t${path.join(overlap ? checkout : other, "dist", "index.js")}`,
          "\t\tgateway",
          "\t}",
          "\tstate = running",
          `\tpid = ${process.pid}`,
          "}",
        ].join("\n"),
      };
    });
    const result = await withMockedPlatform("darwin", () =>
      resolveLiveManagedGatewayDistFence(checkout, { env: { HOME: home }, requireVerified: true }),
    );
    expect(result.refuse).toBe(refuse);
    if (result.refuse) {
      expect(result.message).toContain(overlap ? label : "Cannot verify");
    }
    expect(native.mock.calls.every(([args]) => args[0] === "print")).toBe(true);
  },
);
