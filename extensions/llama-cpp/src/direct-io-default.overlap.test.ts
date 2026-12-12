import fs from "node:fs/promises";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { withMockedPlatform } from "openclaw/plugin-sdk/test-node-mocks";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  execFile: vi.fn(),
  reload: vi.fn(),
  hostManagesLocalService: vi.fn(() => false),
}));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: mocks.execFile,
}));
vi.mock("openclaw/plugin-sdk/ssrf-runtime-internal", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/ssrf-runtime-internal")>()),
  fetchConfiguredLocalOriginWithSsrFGuard: mocks.reload,
  hasManagedProviderLocalServices: mocks.hostManagesLocalService,
}));

import { startDirectIoProbe } from "./direct-io-default.js";
import { prepareManagedLlamaServer, reconcileManagedLlamaServer } from "./managed-server.js";

// Overlapping preparations must end exactly as without the direct I/O default, whatever the
// capability probe does meanwhile. The reference run is the same scenario on a platform where
// the preparation asks nothing and no owned line exists, which leaves the preset update as it
// was before the default existed.
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const OWNED = "load-mode = dio # OpenClaw default\n";
const PROBES = {
  "answers no after every preparation returned": { early: false, output: "none" },
  "answers yes after every preparation returned": { early: false, output: "cuda" },
  "fails between the preparations": { early: true, output: "fail" },
  "answers no between the preparations": { early: true, output: "none" },
  "answers yes between the preparations": { early: true, output: "cuda" },
} as const;
type Probe = keyof typeof PROBES;

type Preparation = {
  preset?: string;
  args?: string[];
  chat?: Parameters<typeof prepareManagedLlamaServer>[0]["chatModel"];
  ids?: string[];
  env?: Record<string, string>;
  otherCommand?: boolean;
  router?: 0 | 1;
};
type Run = {
  root: string;
  prepare: (preparation?: Preparation) => Promise<unknown>;
  // Where a preparation used to wait for the probe: the probe may answer here.
  between: () => Promise<void>;
  reconcile: (router?: 0 | 1) => Promise<void>;
  // What the plugin's Gateway-start service does with the configured provider.
  startProbe: (command?: string) => void;
};
type Observed = { files: Record<string, string | undefined>; reloads: number[] };
type Scenario = {
  finding: string;
  presets?: string[];
  run: (run: Run) => Promise<void>;
  // What the reviewers asserted of the base revision.
  expected: (observed: Observed) => void;
};

const configure = (id: string, contextSize = 4096) => ({
  mode: "configure" as const,
  id,
  path: `/models/${id}.gguf`,
  contextSize,
});
// The real one: a scenario runs twice in a test, so its spy must not wrap an earlier spy.
const rename = fs.rename.bind(fs);
let nextPort = 31_000;

afterEach(() => {
  vi.restoreAllMocks();
  mocks.execFile.mockReset();
  mocks.reload.mockReset();
  mocks.hostManagesLocalService.mockReset();
});

async function observe(scenario: Scenario, probe?: Probe): Promise<Observed> {
  const root = tempDirs.make("llama-server-direct-io-overlap-");
  const commands = [path.join(root, "custom-server"), path.join(root, "other-server")];
  await Promise.all(commands.map((command) => fs.writeFile(command, "custom build")));
  const ports = [nextPort++, nextPort++];
  const answer = createDeferred<void>();
  const { early, output } = probe ? PROBES[probe] : { early: false, output: "none" };
  mocks.execFile.mockImplementation(
    (
      _command: string,
      args: string[],
      _options: unknown,
      callback: (error: unknown, stdout: string, stderr: string) => void,
    ) => {
      void answer.promise.then(() =>
        output === "fail"
          ? callback(new Error("exit 1"), "", "")
          : callback(
              null,
              args[0] === "--help"
                ? "-lm,   --load-mode MODE                 model loading mode (default: auto)"
                : output === "cuda"
                  ? "CUDA0: NVIDIA GB10 (124608 MiB, 114741 MiB free)"
                  : "Available devices:\n  (none)",
              "",
            ),
      );
    },
  );
  mocks.reload.mockResolvedValue({ response: { ok: true }, release: async () => {} });
  // The host reconciles only while it holds a lease on a healthy service.
  const reconcile = (router: 0 | 1 = 0) => {
    mocks.hostManagesLocalService.mockReturnValue(true);
    return reconcileManagedLlamaServer({ baseUrl: `http://127.0.0.1:${ports[router]}/v1` });
  };
  const settle = async (): Promise<Observed> => {
    await reconcile(0);
    await reconcile(1);
    const files: Observed["files"] = {};
    for (const preset of scenario.presets ?? ["models.ini"]) {
      files[preset] = await fs.readFile(path.join(root, preset), "utf8").catch(() => undefined);
    }
    const reloads = ports.map(
      (port) =>
        mocks.reload.mock.calls.filter(([request]) => new URL(request.url).port === String(port))
          .length,
    );
    return { files, reloads };
  };
  return await withMockedPlatform(probe ? "linux" : "darwin", async () => {
    await scenario.run({
      root,
      prepare: (preparation = {}) =>
        prepareManagedLlamaServer({
          chatModel: preparation.chat ?? configure("chat"),
          configuredChatModelIds: preparation.ids,
          port: ports[preparation.router ?? 0],
          embeddingModelPath: "/models/embedding.gguf",
          localService: {
            command: commands[preparation.otherCommand ? 1 : 0]!,
            args: preparation.args ?? [
              "--models-preset",
              path.join(root, preparation.preset ?? "models.ini"),
            ],
            env: preparation.env,
          },
        }),
      between: async () => {
        if (early) {
          answer.resolve();
        }
        await setImmediate();
      },
      reconcile,
      startProbe: (command = commands[0]!) =>
        startDirectIoProbe({
          baseUrl: `http://127.0.0.1:${ports[0]}/v1`,
          models: [{ id: "chat" } as never],
          localService: { command, args: ["--models-preset", path.join(root, "models.ini")] },
        }),
    });
    const observed = await settle();
    // A probe that finishes now only fills the cache: no write, no reload.
    answer.resolve();
    await setImmediate();
    expect(await settle()).toEqual(observed);
    return observed;
  });
}

async function overlap(run: Run, older: Preparation, newer: () => Promise<unknown>) {
  const held = run.prepare(older);
  await run.between();
  await newer();
  await run.between();
  await held;
}

const SCENARIOS: Scenario[] = [
  {
    finding: "a newer load-mode opt-out in the service environment",
    run: (run) =>
      overlap(run, {}, () =>
        run.prepare({ otherCommand: true, env: { LLAMA_ARG_LOAD_MODE: "mmap" } }),
      ),
    expected: ({ files }) => expect(files["models.ini"]).not.toContain("load-mode"),
  },
  {
    finding: "a newer embedding-only setup that removed the chat inventory",
    run: (run) => overlap(run, {}, () => run.prepare({ chat: { mode: "remove" }, ids: [] })),
    expected: ({ files }) => expect(files["models.ini"]).not.toContain("[chat]"),
  },
  {
    finding: "a newer preparation whose preset rename failed",
    run: async (run) => {
      vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
        if ((await fs.readFile(from, "utf8")).includes("ctx-size = 8192")) {
          throw Object.assign(new Error("test disk full"), { code: "ENOSPC" });
        }
        await rename(from, to);
      });
      await overlap(run, {}, () =>
        expect(run.prepare({ chat: configure("chat", 8192) })).rejects.toThrow("test disk full"),
      );
    },
    expected: ({ files }) => expect(files["models.ini"]).toContain("ctx-size = 4096\n"),
  },
  {
    finding: "an intervening chat update and a later embedding refresh",
    run: (run) =>
      overlap(run, {}, async () => {
        await run.prepare({ chat: configure("chat", 8192) });
        await run.prepare({ chat: { mode: "preserve" } });
      }),
    expected: ({ files }) => expect(files["models.ini"]).toContain("ctx-size = 8192\n"),
  },
  {
    finding: "two routers that track one shared preset",
    run: (run) =>
      overlap(run, { ids: ["chat", "other"] }, async () => {
        await run.prepare({ chat: configure("other"), ids: ["chat", "other"], router: 1 });
        await run.reconcile(1);
      }),
    expected: ({ files }) => {
      expect(files["models.ini"]).toContain("[chat]\n");
      expect(files["models.ini"]).toContain("[other]\n");
    },
  },
  {
    finding: "a newer preparation through a symlink to the preset's directory",
    run: async (run) => {
      await fs.symlink(run.root, path.join(run.root, "alias"), "dir");
      await overlap(run, {}, () =>
        run.prepare({ preset: "alias/models.ini", chat: configure("chat", 8192) }),
      );
    },
    expected: ({ files }) => expect(files["models.ini"]).toContain("ctx-size = 8192\n"),
  },
  {
    finding: "a deployment symlink rotated to a new directory",
    presets: ["previous/models.ini", "next/models.ini"],
    run: async (run) => {
      const [previous, current, next] = ["previous", "current", "next"].map((name) =>
        path.join(run.root, name),
      );
      await fs.mkdir(previous!);
      await fs.mkdir(next!);
      await fs.symlink(previous!, current!, "dir");
      // No preparation waits for the probe, so the older one has written before the rotation,
      // as on the base revision. Its probe may still be running or answer afterwards.
      await run.prepare({ preset: "current/models.ini" });
      await run.between();
      const replacement = path.join(run.root, "replacement");
      await fs.symlink(next!, replacement, "dir");
      await fs.rename(replacement, current!);
      await run.prepare({
        preset: "next/models.ini",
        chat: configure("chat", 8192),
        otherCommand: true,
        env: { LLAMA_ARG_LOAD_MODE: "mmap" },
      });
      await run.between();
    },
    expected: ({ files }) => {
      expect(files["next/models.ini"]).toContain("ctx-size = 8192\n");
      expect(files["next/models.ini"]).not.toContain("load-mode");
    },
  },
  {
    finding: "a newer direct service at the same origin",
    presets: ["a.ini"],
    run: (run) =>
      overlap(run, { preset: "a.ini" }, async () => {
        await run.prepare({ args: ["--model", "/models/chat.gguf"], otherCommand: true });
        await run.reconcile();
      }),
    expected: ({ reloads }) => expect(reloads).toEqual([0, 0]),
  },
  {
    finding: "a newer different preset at the same origin",
    presets: ["a.ini", "b.ini"],
    run: (run) =>
      overlap(run, { preset: "a.ini" }, async () => {
        await run.prepare({ preset: "b.ini", otherCommand: true });
        await run.reconcile();
      }),
    expected: ({ files }) => expect(files["b.ini"]).toContain("[chat]\n"),
  },
  {
    finding: "an operator's load mode saved after the newer preparation",
    run: (run) =>
      overlap(
        run,
        { chat: configure("old"), ids: ["old"], env: { LAUNCH: "earlier" } },
        async () => {
          await run.prepare({ chat: configure("current"), ids: ["current"] });
          const preset = path.join(run.root, "models.ini");
          const written = (await fs.readFile(preset, "utf8")).replaceAll(OWNED, "");
          await fs.writeFile(
            preset,
            written.replace("[current]\n", "[current]\nload-mode = mmap\n"),
          );
        },
      ),
    expected: ({ files }) => {
      expect(files["models.ini"]).toContain("[current]\nload-mode = mmap\n");
      expect(files["models.ini"]).not.toContain(OWNED);
    },
  },
  {
    finding: "an operator's configured sibling section saved after the newer preparation",
    run: (run) =>
      overlap(
        run,
        { chat: configure("old"), ids: ["old"], env: { LAUNCH: "earlier" } },
        async () => {
          await run.prepare({ chat: configure("current"), ids: ["current", "sibling"] });
          await fs.appendFile(
            path.join(run.root, "models.ini"),
            "\n[sibling]\nmodel = /models/sibling.gguf\nload-mode = mmap\n",
          );
        },
      ),
    expected: ({ files }) => {
      expect(files["models.ini"]).toContain(
        "[sibling]\nmodel = /models/sibling.gguf\nload-mode = mmap\n",
      );
      expect(files["models.ini"]).toContain("[current]\n");
    },
  },
];

describe.each(SCENARIOS)("overlapping preparations: $finding", (scenario) => {
  it.each(Object.keys(PROBES) as Probe[])(
    "ends as without the default when the probe %s",
    async (probe) => {
      const reference = await observe(scenario);
      scenario.expected(reference);
      const observed = await observe(scenario, probe);
      if (probe !== "answers yes between the preparations") {
        expect(observed).toEqual(reference);
        return;
      }
      // A yes known before a later preparation adds the owned line, and nothing else differs.
      const withoutOwned = Object.fromEntries(
        Object.entries(observed.files).map(([name, preset]) => [
          name,
          preset?.replaceAll(OWNED, ""),
        ]),
      );
      expect(withoutOwned).toEqual(reference.files);
      scenario.expected({ ...observed, files: withoutOwned });
    },
  );
});

const PROBE_COMMANDS = ["--list-devices", "--help"];
const probeCommands = () => mocks.execFile.mock.calls.map(([, args]) => args[0]);
const identity = async (file: string) => {
  const { ino, mtimeMs } = await fs.stat(file);
  return { ino, mtimeMs, contents: await fs.readFile(file, "utf8") };
};

it("leaves the preset and the router alone when the probe answers yes between a turn's two requests", async () => {
  let written: Awaited<ReturnType<typeof identity>> | undefined;
  const scenario: Scenario = {
    finding: "a chat request, then the conversation label request",
    run: async (run) => {
      const preset = path.join(run.root, "models.ini");
      // The chat request: the answer is unknown, the router starts and loads the model.
      await run.prepare();
      await run.reconcile();
      written = await identity(preset);
      // The probe answers yes while the model loads; then the label request arrives.
      await run.between();
      await run.prepare();
      await run.reconcile();
      expect(await identity(preset)).toEqual(written);
      // Later requests of this process keep it so, also for a changed setting of the section.
      await run.prepare();
      expect(await identity(preset)).toEqual(written);
      await run.prepare({ chat: configure("chat", 8192) });
    },
    expected: () => {},
  };
  const observed = await observe(scenario, "answers yes between the preparations");
  expect(written?.contents).not.toContain("load-mode");
  expect(observed.files["models.ini"]).toBe(
    written?.contents.replace("ctx-size = 4096\n", "ctx-size = 8192\n"),
  );
  // The reload after the router's start, as without the default, and one for the context size.
  expect(observed.reloads).toEqual([2, 0]);
  expect(probeCommands()).toEqual(PROBE_COMMANDS);
});

it.each([
  { name: "a symlink to its directory", link: "alias", target: ".", preset: "alias/models.ini" },
  { name: "a symlink to the file", link: "link.ini", target: "models.ini", preset: "link.ini" },
])(
  "does not reload a running router when another names its preset through $name",
  async ({ link, target, preset }) => {
    let written: Awaited<ReturnType<typeof identity>> | undefined;
    const scenario: Scenario = {
      finding: "two names for one preset",
      run: async (run) => {
        const file = path.join(run.root, "models.ini");
        await run.prepare();
        await run.reconcile();
        written = await identity(file);
        await run.between();
        await fs.symlink(target, path.join(run.root, link));
        await run.prepare({ preset, router: 1 });
        await run.prepare();
        expect(await identity(file)).toEqual(written);
      },
      expected: () => {},
    };
    const observed = await observe(scenario, "answers yes between the preparations");
    expect(written?.contents).not.toContain("load-mode");
    // The first router's reload after its start, and the second router's.
    expect(observed.reloads).toEqual([1, 1]);
  },
);

it("writes the line in a process's first update when the Gateway-start probe has answered yes", async () => {
  let first: Awaited<ReturnType<typeof identity>> | undefined;
  const scenario: Scenario = {
    finding: "a Gateway start, then the first turn",
    run: async (run) => {
      const preset = path.join(run.root, "models.ini");
      // A preset an earlier Gateway process wrote without the line.
      await fs.writeFile(preset, "version = 1\n\n[chat]\nmodel = /models/chat.gguf\n");
      run.startProbe();
      run.startProbe();
      await run.between();
      await run.prepare();
      first = await identity(preset);
      await run.reconcile();
      await run.prepare();
      await run.reconcile();
      expect(await identity(preset)).toEqual(first);
    },
    expected: () => {},
  };
  const observed = await observe(scenario, "answers yes between the preparations");
  expect(first?.contents).toMatch(
    /\[chat\]\nmodel = \/models\/chat\.gguf\n[^[]*\nload-mode = dio # OpenClaw default\n/u,
  );
  // Only the reload after the router's start, which happens without the default too.
  expect(observed.reloads).toEqual([1, 0]);
  expect(probeCommands()).toEqual(PROBE_COMMANDS);
});

// The first request beat the probe, so the router that holds the host's lease read a preset
// without the line. Whatever this process prepares next, a late yes must not add it there.
it.each([
  "a second preset at its origin",
  "a direct command at its origin",
  "its service directory link was pointed elsewhere",
  "its lease begins while a later update reads the preset",
  "its lease begins while a later update writes the temporary file",
] as const)("leaves a leased router's preset unchanged after %s", (transition) =>
  withMockedPlatform("linux", async () => {
    const root = tempDirs.make("llama-server-direct-io-leased-");
    const command = path.join(root, "custom-server");
    await fs.writeFile(command, "custom build");
    const [active, other, current] = ["active", "other", "current"].map((name) =>
      path.join(root, name),
    );
    await fs.mkdir(active!);
    await fs.mkdir(other!);
    await fs.symlink(active!, current!, "dir");
    const preset = path.join(active!, "models.ini");
    const answer = createDeferred<void>();
    mocks.execFile.mockImplementation(
      (
        _command: string,
        args: string[],
        _options: unknown,
        callback: (error: unknown, stdout: string, stderr: string) => void,
      ) => {
        void answer.promise.then(() =>
          callback(
            null,
            args[0] === "--help"
              ? "-lm,   --load-mode MODE                 model loading mode (default: auto)"
              : "CUDA0: NVIDIA GB10 (124608 MiB, 114741 MiB free)",
            "",
          ),
        );
      },
    );
    mocks.reload.mockResolvedValue({ response: { ok: true }, release: async () => {} });
    const port = nextPort++;
    const otherPort = nextPort++;
    const prepare = (args: string[], cwd?: string, targetPort = port) =>
      prepareManagedLlamaServer({
        chatModel: configure("chat"),
        port: targetPort,
        embeddingModelPath: "/models/embedding.gguf",
        localService: { command, cwd, args },
      });
    const reconcile = () => reconcileManagedLlamaServer({ baseUrl: `http://127.0.0.1:${port}/v1` });
    const byPath = ["--models-preset", preset];
    const linked = transition === "its service directory link was pointed elsewhere";

    if (linked) {
      await prepare(["--models-preset", "models.ini"], current);
    } else {
      await prepare(byPath);
    }
    const leased = await identity(preset);
    expect(leased.contents).not.toContain("load-mode");
    mocks.hostManagesLocalService.mockReturnValue(true);
    await reconcile();

    if (transition === "a second preset at its origin") {
      await prepare(["--models-preset", path.join(other!, "models.ini")]);
    } else if (transition === "a direct command at its origin") {
      await prepare(["--model", "/models/chat.gguf"]);
    } else if (linked) {
      await fs.unlink(current!);
      await fs.symlink(other!, current!, "dir");
      await prepare(["--models-preset", path.join(other!, "warm.ini")], active, otherPort);
    }
    answer.resolve();
    await setImmediate();
    let io: { mockRestore: () => void } | undefined;
    if (transition === "its lease begins while a later update reads the preset") {
      // The update starts with no lease; an earlier prepared caller acquires one meanwhile.
      mocks.hostManagesLocalService.mockReturnValue(false);
      const readFile = fs.readFile.bind(fs);
      io = vi.spyOn(fs, "readFile").mockImplementation((...params: Parameters<typeof readFile>) => {
        mocks.hostManagesLocalService.mockReturnValue(true);
        return readFile(...params);
      });
    } else if (transition === "its lease begins while a later update writes the temporary file") {
      mocks.hostManagesLocalService.mockReturnValue(false);
      const writeFile = fs.writeFile.bind(fs);
      io = vi
        .spyOn(fs, "writeFile")
        .mockImplementation((...params: Parameters<typeof writeFile>) => {
          mocks.hostManagesLocalService.mockReturnValue(true);
          return writeFile(...params);
        });
    }
    await prepare(byPath, linked ? active : undefined);
    io?.mockRestore();

    expect(await identity(preset)).toEqual(leased);
    await reconcile();
    // As without the default: the reload after the router's start, and one more where the
    // origin's desired preset changed and came back.
    expect(mocks.reload).toHaveBeenCalledTimes(
      transition === "a direct command at its origin" || linked ? 2 : 1,
    );
    expect(probeCommands()).toEqual(PROBE_COMMANDS);
  }),
);

it("starts no probe at Gateway start for a relative command", async () => {
  const scenario: Scenario = {
    finding: "a relative command",
    run: async (run) => {
      run.startProbe("custom-server");
      await run.between();
      await fs.writeFile(path.join(run.root, "models.ini"), "version = 1\n");
    },
    expected: () => {},
  };
  await observe(scenario, "answers yes between the preparations");
  expect(probeCommands()).toEqual([]);
});
