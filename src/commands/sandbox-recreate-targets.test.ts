import { createHash } from "node:crypto";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { waitForAbortSignal } from "../infra/abort-signal.js";

const { spawnCommand } = vi.hoisted(() => ({ spawnCommand: vi.fn() }));
vi.mock("../process/exec.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../process/exec.js")>()),
  spawnCommand,
}));

const terminal = vi.hoisted(() => vi.fn());
vi.mock("node:tty", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:tty")>()),
  isatty: terminal,
}));

const acknowledge = vi.hoisted(() => vi.fn());
vi.mock("@clack/prompts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@clack/prompts")>()),
  text: acknowledge,
}));

beforeEach(() => {
  vi.resetModules();
});
afterEach(async () => {
  const { clearRuntimeConfigSnapshot } = await import("../config/config.js");
  clearRuntimeConfigSnapshot();
});

it("keeps other runtimes manageable beside an unverifiable shared SSH registration", async () => {
  const { withOpenClawTestState } = await import("../test-utils/openclaw-test-state.js");
  const { readRegistryEntry, updateRegistry } = await import("../agents/sandbox/registry.js");
  const { registerSandboxBackend } = await import("../agents/sandbox/backend.js");
  const { setRuntimeConfigSnapshot } = await import("../config/config.js");
  const { sandboxListCommand, sandboxRecreateCommand } = await import("./sandbox.js");
  const { createThrowingTestRuntime } = await import("./test-runtime-config-helpers.js");
  await withOpenClawTestState({ label: "legacy-shared-ssh", layout: "state-only" }, async () => {
    setRuntimeConfigSnapshot({});
    const legacy = {
      containerName: "legacy-remote",
      sessionKey: "shared",
      backendId: "ssh",
      image: "old.example",
      createdAtMs: 1,
      lastUsedAtMs: 1,
    };
    const removeRuntime = vi.fn(async () => {});
    using registrations = new DisposableStack();
    registrations.defer(
      registerSandboxBackend("fixture", {
        factory: async () => {
          throw new Error("Unexpected allocation");
        },
        manager: {
          describeRuntime: async () => ({ running: true, configLabelMatch: true }),
          removeRuntime,
        },
      }),
    );
    await updateRegistry(legacy);
    const stored = await readRegistryEntry(legacy.containerName);
    expect(stored).toMatchObject(legacy);
    await updateRegistry({
      ...legacy,
      containerName: "other",
      backendId: "fixture",
      sessionKey: "agent:main:main",
    });
    const runtime = createThrowingTestRuntime();
    await sandboxListCommand({ browser: false, json: false }, runtime);
    expect(runtime.log).toHaveBeenCalledWith(expect.stringMatching(/unknown.*SSH/i));
    expect(runtime.log).toHaveBeenCalledWith(expect.stringContaining("1 running, 1 unknown"));
    await expect(
      sandboxRecreateCommand({ browser: false, all: true, force: true }, runtime),
    ).rejects.toThrow("exit");
    expect(runtime.log).toHaveBeenCalledWith(expect.stringContaining("1 removed, 1 failed"));
    expect(removeRuntime).toHaveBeenCalledOnce();
    expect(await readRegistryEntry("other")).toBeNull();
    expect(await readRegistryEntry(legacy.containerName)).toEqual(stored);
  });
});

it("keeps both neighbors around an unavailable provider and stops on cancellation", async () => {
  const { withOpenClawTestState } = await import("../test-utils/openclaw-test-state.js");
  const { updateRegistry } = await import("../agents/sandbox/registry.js");
  const { registerSandboxBackend } = await import("../agents/sandbox/backend.js");
  const { listSandboxContainers } = await import("../agents/sandbox/manage.js");
  const { setRuntimeConfigSnapshot } = await import("../config/config.js");
  await withOpenClawTestState({ label: "provider-list", layout: "state-only" }, async () => {
    setRuntimeConfigSnapshot({});
    const unavailable = new Error("provider unavailable");
    let failure = unavailable;
    const calls: string[] = [];
    const removeRuntime = vi.fn(async () => {});
    using registrations = new DisposableStack();
    registrations.defer(
      registerSandboxBackend("fixture", {
        factory: async () => {
          throw new Error("Unexpected allocation");
        },
        manager: {
          describeRuntime: async ({ entry }) => {
            calls.push(entry.containerName);
            if (entry.containerName === "b") {
              throw failure;
            }
            return { running: true, configLabelMatch: true };
          },
          removeRuntime,
        },
      }),
    );
    for (const name of ["a", "b", "c", "d"]) {
      await updateRegistry({
        containerName: name,
        sessionKey: "agent:main:" + name,
        image: name,
        createdAtMs: 1,
        lastUsedAtMs: 1,
        backendId: name === "c" ? "missing" : "fixture",
      });
    }
    const rows = await listSandboxContainers();
    expect(rows.map(({ image, running, imageMatch }) => [image, running, imageMatch])).toEqual([
      ["a", true, true],
      ["b", null, null],
      ["c", null, null],
      ["d", true, true],
    ]);
    await expect(listSandboxContainers({ requireLiveStatus: true })).rejects.toBe(unavailable);
    for (failure of [
      new DOMException("cancelled", "AbortError"),
      new Error("This operation was aborted"),
    ]) {
      calls.length = 0;
      await expect(listSandboxContainers()).rejects.toBe(failure);
      expect(calls).toEqual(["a", "b"]);
    }
    expect(removeRuntime).not.toHaveBeenCalled();
  });
});

it.each(["container", "browser"] as const)(
  "binds a shared %s on exact offline confirmation and keeps a later replacement unverified",
  async (kind) => {
    const { withOpenClawTestState } = await import("../test-utils/openclaw-test-state.js");
    const { sandboxBindOriginalCommand, sandboxListCommand, sandboxRecreateCommand } =
      await import("./sandbox.js");
    const { setRuntimeConfigSnapshot } = await import("../config/config.js");
    const { createThrowingTestRuntime } = await import("./test-runtime-config-helpers.js");
    const { readSharedSandboxMounts, updateRegistry, updateBrowserRegistry } =
      await import("../agents/sandbox/registry.js");
    const commands = await import("../agents/sandbox/container-engine.js");
    const namespace = await import("../agents/sandbox/docker-mount-source.js");
    const fs = await import("node:fs/promises");
    await withOpenClawTestState(
      {
        label: "shared-live",
        layout: "state-only",
        env: {
          OPENCLAW_SHELL: undefined,
          DOCKER_HOST: "unix:///tmp/fixture.sock",
          OPENCLAW_TIMEOUTS: JSON.stringify({ "sandbox.inspect": 90 }),
        },
      },
      async (state) => {
        const browser = kind === "browser";
        const workspaceDir = state.path("legacy");
        await fs.mkdir(workspaceDir);
        const marker = state.path("legacy", "owner.txt");
        await fs.writeFile(marker, "keep");
        const entry = {
          containerName: "old-shared",
          sessionKey: "shared",
          workspaceDir,
          image: "original",
          configHash: "saved",
          createdAtMs: 123,
          lastUsedAtMs: 456,
        };
        const put = async (lastUsedAtMs: number) =>
          browser
            ? updateBrowserRegistry({ ...entry, cdpPort: 9999, lastUsedAtMs })
            : updateRegistry({ ...entry, backendId: "docker", lastUsedAtMs });
        await put(456);
        const instance = "a".repeat(64);
        const live = {
          Id: instance,
          Name: "/old-shared",
          State: { Running: true, Paused: false, Pid: 88, Restarting: false },
          AutoRemove: false,
          RestartPolicy: { Name: "no" },
          ExecIDs: [] as string[],
          Labels: {
            "openclaw.sandbox": "1",
            "openclaw.sessionKey": "shared",
            "openclaw.configHash": "saved",
            "openclaw.sandboxBrowser": browser ? "1" : "0",
          },
          Mounts: [{ Type: "bind", Source: workspaceDir, Destination: "/workspace", RW: true }],
        };
        using sourceNamespace = vi
          .spyOn(namespace, "resolveDockerSourceNamespace")
          .mockResolvedValue(undefined);
        let daemonId = "original";
        let failInspection: "inspect" | "timeout" | undefined;
        using engine = vi
          .spyOn(commands, "execContainer")
          .mockImplementation(async (_engine, args, options) => {
            if (args[0] === "rm" && args.at(-1) === "sibling") {
              return { code: 0, stdout: "", stderr: "" };
            }
            if (failInspection && args[0] === "inspect" && args.at(-1) === entry.containerName) {
              const failure = failInspection;
              failInspection = undefined;
              if (failure === "timeout") {
                await waitForAbortSignal(
                  expectDefined(options?.signal, "shared inspection signal"),
                );
                throw new DOMException("Aborted", "AbortError");
              }
              return { code: 1, stdout: "", stderr: "transport unavailable" };
            }
            if (args[0] !== "info" && args[0] !== "inspect") {
              throw new Error("Unexpected Docker mutation");
            }
            if (args.at(-1) === "sibling") {
              const neighborState = {
                Id: "c".repeat(64),
                State: live.State,
                Labels: {},
                Mounts: [],
              };
              const stdout =
                args[2] === "{{.Config.Image}}" ? entry.image : JSON.stringify(neighborState);
              return { code: 0, stdout, stderr: "" };
            }
            if (args[2] === "{{.Config.Image}}") {
              return { code: 0, stdout: "live-image", stderr: "" };
            }
            return {
              code: 0,
              stdout:
                args[0] === "info"
                  ? daemonId
                  : JSON.stringify({
                      ...live,
                      Image: args[2]?.includes(".Config.Image") ? "live-image" : undefined,
                    }),
              stderr: "",
            };
          });
        const run = (daemon = "original") =>
          sandboxBindOriginalCommand(
            { runtime: entry.containerName, browser, daemon, instance },
            createThrowingTestRuntime(),
          );
        terminal.mockReturnValue(false);
        await expect(run()).rejects.toThrow(/terminal/i);
        terminal.mockReturnValue(true);
        await expect(run("wrong")).rejects.toThrow(/daemon/i);
        live.ExecIDs.push("active");
        await expect(run()).rejects.toThrow(/active|busy|idle/i);
        live.ExecIDs = [];
        const phrase = "bind " + kind + " old-shared 123 original " + instance;
        acknowledge.mockResolvedValueOnce("yes");
        await expect(run()).rejects.toThrow(/acknowledg/i);
        acknowledge.mockImplementationOnce(() => {
          live.Id = "b".repeat(64);
          return phrase;
        });
        await expect(run()).rejects.toThrow(/identity/i);
        live.Id = instance;
        acknowledge.mockImplementationOnce(async () => {
          await put(789);
          return phrase;
        });
        await expect(run()).rejects.toThrow(/changed/i);
        const stored = async () => (await readSharedSandboxMounts())[0]?.entry;
        expect((await stored())?.dockerDaemonId).toBeUndefined();
        acknowledge.mockResolvedValueOnce(phrase);
        await run();
        const bound = await stored();
        expect(bound).toMatchObject({
          ...entry,
          lastUsedAtMs: 789,
          dockerDaemonId: "original",
          instanceId: instance,
        });
        expect(await fs.readFile(marker, "utf8")).toBe("keep");
        expect(sourceNamespace).toHaveBeenCalled();
        expect(engine.mock.calls.every(([, args]) => ["info", "inspect"].includes(args[0]!))).toBe(
          true,
        );
        for (const image of ["live-image", "replacement-image"]) {
          setRuntimeConfigSnapshot({
            agents: { defaults: { sandbox: { docker: { image }, browser: { image } } } },
          });
          engine.mockClear();
          const listing = createThrowingTestRuntime();
          await sandboxListCommand({ browser, json: false }, listing);
          expect(listing.log).toHaveBeenCalledWith(
            expect.stringContaining(
              image === "live-image" ? "live-image ✓" : "live-image ⚠️  mismatch",
            ),
          );
          const inspections = engine.mock.calls.filter(([, args]) => args[0] === "inspect");
          expect(inspections).toHaveLength(1);
          expect(inspections[0]?.[2]?.signal).toBeDefined();
        }
        live.Id = "b".repeat(64);
        setRuntimeConfigSnapshot({});
        engine.mockRejectedValueOnce(new Error("engine unavailable"));
        const unavailable = createThrowingTestRuntime();
        await sandboxListCommand({ browser, json: false }, unavailable);
        expect(unavailable.log).toHaveBeenCalledWith(
          expect.stringMatching(/unknown.*Docker inspection failed/i),
        );
        for (const [failure, message] of [
          ["instance", /old-shared.*identity changed/i],
          ["daemon", /old-shared.*original Docker daemon/i],
          ["inspect", /old-shared.*transport unavailable/i],
          ["timeout", /old-shared.*timed out/i],
        ] as const) {
          live.Id = failure === "instance" ? "b".repeat(64) : instance;
          daemonId = failure === "daemon" ? "replacement" : "original";
          engine.mockClear();
          const runtime = createThrowingTestRuntime();
          const neighbor = { ...entry, containerName: "sibling", sessionKey: "agent:main:main" };
          if (browser) {
            await updateBrowserRegistry({ ...neighbor, cdpPort: 9998 });
          } else {
            await updateRegistry(neighbor);
          }
          const inspection = failure === "inspect" || failure === "timeout";
          if (inspection) {
            const cancel = new DOMException("canceled", "AbortError");
            engine.mockRejectedValueOnce(cancel);
            await expect(sandboxListCommand({ browser, json: false }, runtime)).rejects.toBe(
              cancel,
            );
            engine.mockRejectedValueOnce(cancel);
            await expect(
              sandboxRecreateCommand({ browser, all: true, force: true }, runtime),
            ).rejects.toBe(cancel);
            failInspection = failure;
          }
          await sandboxListCommand({ browser, json: false }, runtime);
          expect(runtime.log).toHaveBeenCalledWith(
            expect.stringMatching(
              inspection ? /unknown.*Docker inspection failed/i : /unknown.*Docker.*identity/i,
            ),
          );
          expect(runtime.log).toHaveBeenCalledWith(expect.stringContaining("1 running, 1 unknown"));
          expect(await stored()).toEqual(bound);
          failInspection = inspection ? failure : undefined;
          await expect(
            sandboxRecreateCommand({ browser, all: true, force: true }, runtime),
          ).rejects.toThrow("exit");
          expect(runtime.log).toHaveBeenCalledWith(expect.stringContaining("1 removed, 1 failed"));
          expect(runtime.error).toHaveBeenCalledWith(expect.stringMatching(message));
          expect(
            engine.mock.calls.filter(([, args]) => args[0] === "rm").map(([, args]) => args.at(-1)),
          ).toEqual(["sibling"]);
          expect(await stored()).toEqual(bound);
        }
      },
    );
  },
);

it.each(["container", "browser"] as const)(
  "retains an orphaned shared %s until the local owner attests to that exact registration",
  async (kind) => {
    const { withOpenClawTestState } = await import("../test-utils/openclaw-test-state.js");
    const { sandboxRetireOrphanCommand } = await import("./sandbox.js");
    const { createThrowingTestRuntime } = await import("./test-runtime-config-helpers.js");
    const { readSharedSandboxMounts, updateRegistry, updateBrowserRegistry } =
      await import("../agents/sandbox/registry.js");
    const { retainSandboxContainerUsage } = await import("../agents/sandbox/container-usage.js");
    const persistent = await import("../agents/sandbox/persistent-exec.js");
    const fs = await import("node:fs/promises");
    await withOpenClawTestState(
      { label: "shared-orphan", layout: "state-only", env: { OPENCLAW_SHELL: undefined } },
      async (state) => {
        const browser = kind === "browser";
        const entry = {
          containerName: "old-shared",
          sessionKey: "shared",
          workspaceDir: state.path("legacy"),
          image: "test",
          configHash: "saved",
          createdAtMs: 123,
          lastUsedAtMs: 456,
        };
        await fs.mkdir(entry.workspaceDir);
        const marker = state.path("legacy", "team.txt");
        await fs.writeFile(marker, "team");
        const put = async (lastUsedAtMs: number) =>
          browser
            ? updateBrowserRegistry({ ...entry, cdpPort: 9011, lastUsedAtMs })
            : updateRegistry({ ...entry, backendId: "docker", lastUsedAtMs });
        await put(456);
        await updateRegistry({
          ...entry,
          containerName: "unrelated",
          backendId: "docker",
          dockerDaemonId: "known",
        });
        const run = (runtime = entry.containerName) =>
          sandboxRetireOrphanCommand({ runtime, browser }, createThrowingTestRuntime());
        terminal.mockReturnValue(false);
        await expect(run()).rejects.toThrow(/terminal/i);
        terminal.mockReturnValue(true);
        vi.stubEnv("OPENCLAW_SHELL", "exec");
        try {
          await expect(run()).rejects.toThrow(/terminal/i);
        } finally {
          vi.unstubAllEnvs();
        }
        await expect(run("unknown")).rejects.toThrow(/registration/i);
        if (!browser) {
          await expect(run("unrelated")).rejects.toThrow(/known runtime/i);
        }
        const confirmation = "retired " + kind + " old-shared 123";
        acknowledge.mockResolvedValueOnce("yes");
        await expect(run()).rejects.toThrow(/acknowledg/i);
        acknowledge.mockResolvedValue(confirmation);
        using inspect = vi
          .spyOn(await import("../agents/sandbox/container-inspect.js"), "containerState")
          .mockResolvedValue({ exists: false, running: false });
        const release = retainSandboxContainerUsage("shared");
        try {
          await expect(run()).rejects.toThrow(/active/i);
        } finally {
          release();
        }
        using custody = vi
          .spyOn(persistent, "hasSandboxPersistentExecCustody")
          .mockResolvedValue(true);
        await expect(run()).rejects.toThrow(/persistent/i);
        custody.mockResolvedValue(false);
        inspect.mockRejectedValueOnce(new Error("engine unavailable"));
        await expect(run()).rejects.toThrow(/engine unavailable/i);
        inspect.mockResolvedValueOnce({
          exists: true,
          running: true,
          id: "a".repeat(64),
          shared: true,
          sandbox: true,
          browser,
          readOnlyRoot: false,
          configHash: "saved",
          mounts: [],
        });
        await expect(run()).rejects.toThrow(/exists/i);
        acknowledge.mockImplementationOnce(async () => {
          await put(789);
          return confirmation;
        });
        await expect(run()).rejects.toThrow(/changed/i);
        expect(
          (await readSharedSandboxMounts()).map((row) => row.entry.containerName).toSorted(),
        ).toEqual(["old-shared", "unrelated"]);
        await run();
        expect((await readSharedSandboxMounts()).map((row) => row.entry.containerName)).toEqual([
          "unrelated",
        ]);
        expect(await fs.readFile(marker, "utf8")).toBe("team");
      },
    );
  },
);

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

        const list = createThrowingTestRuntime();
        await sandboxListCommand({ browser: false, json: true }, list);
        const output: unknown = JSON.parse(String(vi.mocked(list.log).mock.calls[0]?.[0]));
        const [active, inactive] = mismatchedTarget ? [newEntry, oldEntry] : [oldEntry, newEntry];
        expect(output).toMatchObject({
          containers: expect.arrayContaining([
            expect.objectContaining({
              containerName: active.containerName,
              running: true,
              imageMatch: true,
            }),
            expect.objectContaining({
              containerName: inactive.containerName,
              running: null,
              imageMatch: null,
              unknownReason: "inspection",
            }),
          ]),
        });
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
