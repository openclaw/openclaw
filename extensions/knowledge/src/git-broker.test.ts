import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { setImmediate } from "node:timers/promises";
import { MessageChannel, type Worker } from "node:worker_threads";
import { runExec, runUtf8CommandWithTimeout } from "openclaw/plugin-sdk/process-runtime";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { serveGit } from "./git-broker.js";
import type { GitRequest } from "./git-command.js";
import { StorageClient } from "./storage-client.js";
import { createVault, plainAccess, useTestTempDirs } from "./test-support.js";

// mock-isolation: the spawn broker belongs to a running Gateway; only its command entry point is replaced.
vi.mock("openclaw/plugin-sdk/process-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/process-runtime")>()),
  runUtf8CommandWithTimeout: vi.fn(),
}));

const dirs = useTestTempDirs();
const workerOf = (client: object) => Reflect.get(client, "worker") as Worker | undefined;
const command = vi.mocked(runUtf8CommandWithTimeout);
type Outcome = Awaited<ReturnType<typeof runUtf8CommandWithTimeout>>;
const outcome = (code: number | null, stdout = ""): Outcome => ({
  code,
  stdout,
  stderr: "",
  signal: null,
  killed: false,
  termination: "exit",
});

beforeEach(() => {
  command.mockReset();
});

async function fixture(gitTimeoutMs?: number) {
  const { config, root } = await createVault(dirs.make("knowledge-git-broker-"));
  const client = new StorageClient({
    ...config,
    ...(gitTimeoutMs === undefined
      ? {}
      : { timeouts: { "plugin.knowledge.git-command": gitTimeoutMs } }),
  });
  onTestFinished(() => client.close());
  const save = (title: string) =>
    client.call("save", plainAccess(), {
      value: { requestId: randomUUID(), title, type: "concept", body: `${title} body` },
      actor: "agent",
    });
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  return { client, save, git };
}

const runLikeBroker: typeof runUtf8CommandWithTimeout = async (argv, options) => {
  if (typeof options === "number") {
    throw new TypeError("Expected command options.");
  }
  try {
    const { stdout } = await runExec(argv[0]!, argv.slice(1), {
      cwd: options.cwd,
      input: options.input,
      baseEnv: options.baseEnv,
      env: options.env,
      timeoutMs: options.timeoutMs,
      maxBuffer: 64 * 1024 * 1024,
    });
    return outcome(0, stdout);
  } catch {
    return outcome(1);
  }
};

it.each([
  { timeout: undefined, ordinary: 10_000, batch: 10_020 },
  { timeout: 2_500, ordinary: 2_500, batch: 2_500 },
  { timeout: 30_000, ordinary: 30_000, batch: 30_000 },
])(
  "records every worker checkpoint through broker-only commands with timeout $timeout",
  async ({ timeout, ordinary, batch }) => {
    command.mockImplementation(runLikeBroker);
    const { save, git } = await fixture(timeout);

    const first = await save("First");
    const second = await save("Second");

    expect([first.git?.state, second.git?.state]).toStrictEqual(["committed", "committed"]);
    expect(git("rev-list", "--count", "HEAD")).toBe("2");
    expect(git("diff", "--cached", "--name-only")).toBe("");
    expect(command).toHaveBeenCalled();
    for (const [argv, options] of command.mock.calls) {
      const batched = argv.includes("hash-object") || argv.includes("update-index");
      expect(options).toMatchObject({
        joinBrokerCleanup: true,
        timeoutMs: batched ? batch : ordinary,
      });
    }
    const listings = command.mock.calls
      .map(([argv]) => argv)
      .filter((argv) => argv.includes("ls-tree") || argv.includes("--stage"));
    expect(listings.length).toBeGreaterThan(0);
    expect(listings.every((argv) => argv.at(-1)?.startsWith("private/"))).toBe(true);
  },
);

it("commits in the worker when no spawn broker is available", async () => {
  command.mockRejectedValue(
    Object.assign(new Error("Command requires the spawn broker"), {
      code: "ERR_SPAWN_BROKER_UNAVAILABLE",
    }),
  );
  const { save, git } = await fixture();

  expect((await save("Local")).git?.state).toBe("committed");
  expect(git("rev-list", "--count", "HEAD")).toBe("1");
});

it("keeps the saved record and commits it later when a brokered command fails", async () => {
  command.mockResolvedValue(outcome(null));
  const { save, git } = await fixture();

  const interrupted = await save("Interrupted");
  expect(interrupted.state).toBe("published");
  expect(interrupted.git?.state).toBe("pending");

  command.mockImplementation(runLikeBroker);
  await save("Recovered");
  expect(git("rev-list", "--count", "HEAD")).toBe("2");
});

function heldCommand() {
  const started = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  onTestFinished(() => release.resolve());
  command.mockImplementationOnce(async (_argv, options) => {
    const signal = typeof options === "object" ? options.signal : undefined;
    signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
    started.resolve();
    await release.promise;
    return { ...outcome(null), termination: "signal" };
  });
  return { started: started.promise, aborted: aborted.promise, release: release.resolve };
}

it("closing the store cancels a running brokered command and waits for it", async () => {
  const held = heldCommand();
  const { client, save } = await fixture();
  const settled = expect(save("Closing")).rejects.toThrow("Knowledge storage stopped");
  await held.started;

  let closed = false;
  const closing = client.close().then(() => {
    closed = true;
  });
  await held.aborted;
  await settled;
  expect(closed).toBe(false);

  held.release();
  await closing;
});

it("a replacement channel holds its first request until the previous one stops", async () => {
  command.mockResolvedValue(outcome(0, "ready"));
  const previous = Promise.withResolvers<void>();
  const { port1: requester, port2: port } = new MessageChannel();
  const stop = serveGit({ type: "git", port, signal: new SharedArrayBuffer(4) }, previous.promise);
  onTestFinished(async () => {
    previous.resolve();
    await stop();
    requester.close();
  });
  const received = once(port, "message");
  const reply = once(requester, "message");

  const request: GitRequest = {
    id: 1,
    command: { argv: ["git", "version"], cwd: ".", env: {}, timeoutMs: 1000 },
  };
  requester.postMessage(request, []);
  await received;
  await setImmediate();
  expect(command).not.toHaveBeenCalled();

  previous.resolve();
  expect(await reply).toStrictEqual([{ id: 1, result: { status: 0, stdout: "ready" } }]);
});

it("a lost worker's command is cancelled and its save is recorded once by the replacement", async () => {
  const held = heldCommand();
  const { client, save, git } = await fixture();
  const lost = expect(save("Lost")).rejects.toThrow("Knowledge storage worker exited");
  await held.started;
  await workerOf(client)?.terminate();
  await lost;

  command.mockImplementation(runLikeBroker);
  const replacement = save("Replacement");
  await held.aborted;
  held.release();

  expect((await replacement).git?.state).toBe("committed");
  expect(git("rev-list", "--count", "HEAD")).toBe("2");
});

it("a command that finishes after its checkpoint was retried changes nothing", async () => {
  let late: (() => ReturnType<typeof runUtf8CommandWithTimeout>) | undefined;
  command.mockImplementation(async (argv, options) => {
    if (!late && argv.includes("update-ref")) {
      late = () => runLikeBroker(argv, options);
      throw new Error("Command process cleanup could not be confirmed");
    }
    return runLikeBroker(argv, options);
  });
  const { save, git } = await fixture();

  expect((await save("Unconfirmed")).git?.state).toBe("pending");
  expect((await save("Next")).git?.state).toBe("committed");
  const history = git("rev-parse", "HEAD");
  expect(git("rev-list", "--count", "HEAD")).toBe("2");

  expect((await late?.())?.code).toBe(1);
  expect(git("rev-parse", "HEAD")).toBe(history);
  expect(git("diff", "--cached", "--name-only")).toBe("");
  expect((await save("After")).git?.state).toBe("committed");
  expect(git("rev-list", "--count", "HEAD")).toBe("3");
});
