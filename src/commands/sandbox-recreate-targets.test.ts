import { createHash } from "node:crypto";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { spawnCommand } = vi.hoisted(() => ({ spawnCommand: vi.fn() }));
vi.mock("../process/exec.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../process/exec.js")>()),
  spawnCommand,
}));

beforeEach(() => {
  vi.resetModules();
});
afterEach(async () => {
  const { clearRuntimeConfigSnapshot } = await import("../config/config.js");
  clearRuntimeConfigSnapshot();
});

it.each([
  { browser: false, scope: "session", mismatchedTarget: false },
  { browser: false, scope: "agent", mismatchedTarget: false },
  { browser: true, scope: "session", mismatchedTarget: false },
  { browser: true, scope: "agent", mismatchedTarget: false },
  { browser: false, scope: "exact", mismatchedTarget: false },
  { browser: true, scope: "exact", mismatchedTarget: false },
  { browser: false, scope: "session", mismatchedTarget: true },
  { browser: false, scope: "agent", mismatchedTarget: true },
] as const)(
  "recreates only $scope-selected runtimes (browser: $browser, mismatched target: $mismatchedTarget)",
  async ({ browser, scope, mismatchedTarget }) => {
    const { readBrowserRegistry, readRegistryEntry, updateBrowserRegistry, updateRegistry } =
      await import("../agents/sandbox/registry.js");
    const { setRuntimeConfigSnapshot } = await import("../config/config.js");
    const { withOpenClawTestState } = await import("../test-utils/openclaw-test-state.js");
    const { sandboxListCommand, sandboxRecreateCommand } = await import("./sandbox.js");
    const { createThrowingTestRuntime } = await import("./test-runtime-config-helpers.js");
    const oldUri = "unix:///tmp/old-podman.sock";
    const newUri = "unix:///tmp/new-podman.sock";
    await withOpenClawTestState(
      {
        label: "recreate-targets",
        layout: "state-only",
        env: {
          CONTAINER_CONNECTION: undefined,
          CONTAINER_SSHKEY: undefined,
          CONTAINER_HOST: mismatchedTarget ? newUri : oldUri,
        },
      },
      async () => {
        const image = "openclaw-sandbox:test";
        const common = { createdAtMs: 1, lastUsedAtMs: 1, image };
        setRuntimeConfigSnapshot({
          agents: {
            defaults: { sandbox: { backend: "podman", docker: { image }, browser: { image } } },
          },
        });
        const entry = (name: string, uri: string) => ({
          ...common,
          containerName: `${name}-runtime`,
          backendId: "podman",
          backendTarget: {
            key: `socket:${createHash("sha256").update(uri).digest("hex").slice(0, 32)}`,
            globalArgs: ["--url", uri],
          },
          runtimeLabel: `${name}-label`,
          configLabelKind: "Image",
          sessionKey: scope === "exact" ? "shared" : `agent:${name}:current`,
        });
        const oldEntry = entry("old", oldUri);
        const newEntry = entry("new", newUri);
        await updateRegistry(oldEntry);
        await updateRegistry(newEntry);
        for (const name of ["old", "new"]) {
          await updateBrowserRegistry({
            ...common,
            containerName: `${name}-browser`,
            sessionKey: scope === "exact" ? "shared" : `agent:${name}:current`,
            ...(scope === "exact"
              ? {
                  configHash: "browser-config",
                  backendTarget: {
                    key: "docker:original",
                    globalArgs: ["--host", "unix:///tmp/fixture.sock"],
                  },
                }
              : {}),
            cdpPort: 9222,
          });
        }
        if (scope === "exact" && browser) {
          await updateBrowserRegistry({
            ...common,
            containerName: "legacy-browser",
            sessionKey: "shared",
            cdpPort: 9223,
          });
        }
        const physical = new Map([
          [oldUri, new Set([oldEntry.containerName])],
          [newUri, new Set([newEntry.containerName])],
          ["docker", new Set(["old-browser", "new-browser"])],
        ]);
        const containerIds = new Map([
          [oldEntry.containerName, "1".repeat(64)],
          [newEntry.containerName, "2".repeat(64)],
          ["old-browser", "3".repeat(64)],
          ["new-browser", "4".repeat(64)],
        ]);
        const calls: string[][] = [];
        const success = { failed: false, isCanceled: false, exitCode: 0, stderr: Buffer.alloc(0) };
        const responses: Record<string, string> = {
          info: "true\ttrue\t\t5.0.0\n",
          system: "[]",
          rm: "",
          "inspect:{{.State.Running}}": "true",
          "inspect:{{.ImageName}}\t{{.Image}}": `${image}\tsha256:fixture`,
          "inspect:{{.Config.Image}}": image,
        };
        spawnCommand.mockImplementation(async (argv: string[]) => {
          const [rawCommand, ...args] = argv;
          const command = expectDefined(rawCommand, "container engine command");
          calls.push(argv);
          let target = command === "docker" ? "docker" : process.env.CONTAINER_HOST!;
          if (args[0] === "--host") {
            expect(args[1]).toBe("unix:///tmp/fixture.sock");
            args.splice(0, 2);
            if (args.at(0) === "info") {
              return { ...success, stdout: Buffer.from("original") };
            }
          }
          if (args[0] === "--url") {
            target = expectDefined(args[1], "Podman --url value");
            args.splice(0, 2);
          }
          expect(["info", "system", "inspect", "rm"]).toContain(args[0]);
          if (args[0] === "inspect") {
            if (
              target === "docker" &&
              args[2] === "{{.Id}}" &&
              !physical.get(target)?.has(args.at(-1)!)
            ) {
              return {
                ...success,
                failed: true,
                exitCode: 1,
                stderr: Buffer.from("No such container"),
                stdout: Buffer.alloc(0),
              };
            }
            expect(physical.get(target)?.has(args.at(-1)!)).toBe(true);
          } else if (args[0] === "rm") {
            const name = target === "docker" && scope === "exact" ? "old-browser" : args.at(-1)!;
            expect(physical.get(target)?.delete(name)).toBe(true);
          }
          const key = args[0] === "inspect" ? `inspect:${args[2]}` : args[0];
          const stdout =
            args[0] === "inspect" && args[2]?.includes('"State":{{json .State}}')
              ? JSON.stringify({
                  Id: expectDefined(containerIds.get(args.at(-1)!), "synthetic container ID"),
                  State: { Running: true, Paused: false },
                  ReadonlyRootfs: false,
                  Labels: {
                    "openclaw.configHash": "browser-config",
                    "openclaw.sandbox": "1",
                    "openclaw.sandboxBrowser": "1",
                    "openclaw.sessionKey": "shared",
                  },
                  Mounts: [],
                })
              : expectDefined(responses[key!], "supported container command/format");
          return { ...success, stdout: Buffer.from(stdout) };
        });
        const runtime = createThrowingTestRuntime();
        const removedName = browser ? "old-browser" : oldEntry.containerName;
        const recreate = () =>
          sandboxRecreateCommand(
            {
              all: false,
              ...(scope === "agent" ? { agent: "old" } : { session: oldEntry.sessionKey }),
              runtime: scope === "exact" ? removedName : undefined,
              browser,
              force: true,
            },
            runtime,
          );

        await expect(sandboxListCommand({ browser: false, json: true }, runtime)).rejects.toThrow(
          "active Podman connection changed",
        );
        if (mismatchedTarget) {
          await expect(recreate()).rejects.toThrow("active Podman connection changed");
          expect(await readRegistryEntry(oldEntry.containerName)).toEqual(oldEntry);
          expect(calls.some((call) => call.includes("rm"))).toBe(false);
          return;
        }
        expect(calls.some((call) => call.includes("rm"))).toBe(false);
        calls.length = 0;
        if (scope === "exact") {
          const selected = {
            all: false,
            session: "shared",
            runtime: removedName,
            browser,
            force: true,
          };
          for (const options of [
            { ...selected, session: "other" },
            { ...selected, runtime: "missing" },
            { ...selected, browser: !browser },
          ]) {
            await sandboxRecreateCommand(options, runtime);
          }
          for (const options of [
            { ...selected, runtime: " " },
            { ...selected, session: undefined, all: true },
            { ...selected, session: undefined, agent: "old" },
          ]) {
            await expect(sandboxRecreateCommand(options, runtime)).rejects.toThrow("exit");
          }
          expect(calls).toEqual([]);
        }
        if (scope === "exact" && browser) {
          await sandboxListCommand({ browser: true, json: false }, runtime);
          expect(runtime.log).toHaveBeenCalledWith(
            expect.stringMatching(/Status:.*unknown.*(owner|daemon)/i),
          );
          await expect(
            sandboxRecreateCommand(
              {
                all: false,
                session: "shared",
                browser: true,
                runtime: "legacy-browser",
                force: true,
              },
              runtime,
            ),
          ).rejects.toThrow(/original Docker daemon|exit/i);
          expect(runtime.log).toHaveBeenCalledWith(
            expect.stringMatching(/legacy-browser.*unknown/i),
          );
          expect(calls.some((call) => call.includes("rm"))).toBe(false);
          calls.length = 0;
        }
        await recreate();

        expect(runtime.log).toHaveBeenCalledWith(
          expect.stringContaining(browser ? removedName : "old-label (old-runtime) [podman]"),
        );
        expect(calls.filter((call) => call.includes("rm"))).toEqual([
          browser
            ? [
                "docker",
                ...(scope === "exact" ? ["--host", "unix:///tmp/fixture.sock"] : []),
                "rm",
                "-f",
                scope === "exact" ? containerIds.get(removedName) : removedName,
              ]
            : ["podman", ...oldEntry.backendTarget.globalArgs, "rm", "-f", removedName],
        ]);
        expect(calls.every(([command]) => command === (browser ? "docker" : "podman"))).toBe(true);
        expect(calls.flat()).not.toContain(newEntry.containerName);
        expect(calls.flat()).not.toContain("new-browser");
        expect(await readRegistryEntry(newEntry.containerName)).toEqual(newEntry);
        expect(await readRegistryEntry(oldEntry.containerName)).toEqual(browser ? oldEntry : null);
        expect(
          (await readBrowserRegistry()).entries.map(({ containerName }) => containerName),
        ).toEqual(
          browser
            ? scope === "exact"
              ? ["legacy-browser", "new-browser"]
              : ["new-browser"]
            : ["new-browser", "old-browser"],
        );
      },
    );
  },
);
