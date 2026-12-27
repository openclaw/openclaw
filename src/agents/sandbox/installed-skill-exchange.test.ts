import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { getProcessSupervisor } from "../../process/supervisor/index.js";
import { withPluginExecCall } from "../plugin-session-exec.js";
import type {
  SandboxBackendHandle,
  SandboxInstalledSkillAttestation,
} from "./backend-handle.types.js";
import { bindInstalledSkillExchange } from "./installed-skill-exchange.js";
import { SkillFrameReader } from "./skill-frame-reader.js";

const cleanupDiagnostic = vi.hoisted(() => vi.fn());
vi.mock("../../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (name: string) => {
      const logger = actual.createSubsystemLogger(name);
      return name === "sandbox/installed-skill" ? { ...logger, error: cleanupDiagnostic } : logger;
    },
  };
});

describe("installed skill records", () => {
  it("decodes a fragmented multibyte record up to its byte cap and consumes EOF", async () => {
    const frames = new SkillFrameReader(4);
    const read = frames.read();
    const encoded = Buffer.from("🦊\n");
    frames.push(encoded.subarray(0, 1));
    frames.push(encoded.subarray(1, 3));
    frames.push(encoded.subarray(3));
    expect(await read).toBe("🦊");
    frames.close();
    expect(await frames.read()).toBeNull();
    frames.assertDrained();
  });

  it("rejects oversized, incomplete, invalid UTF-8 and trailing records", async () => {
    expect(() => new SkillFrameReader(2).push(Buffer.from("abc"))).toThrow(/byte limit/);
    expect(() => new SkillFrameReader(4).push(Buffer.from([0xff, 10]))).toThrow();
    expect(() => new SkillFrameReader(4).push(Buffer.from("a\r\n"))).toThrow(/invalid/);
    const partial = new SkillFrameReader(4);
    const pending = partial.read();
    partial.push(Buffer.from("ab"));
    expect(() => partial.close()).toThrow(/unterminated/);
    await expect(pending).rejects.toThrow(/unterminated/);
    const trailing = new SkillFrameReader(4);
    trailing.push(Buffer.from("one\n"));
    expect(await trailing.read()).toBe("one");
    trailing.push(Buffer.from("two\n"));
    trailing.close();
    expect(() => trailing.assertDrained()).toThrow(/trailing/);
    const revoked = new Error("Exchange closed");
    trailing.fail(revoked);
    await expect(trailing.read()).rejects.toBe(revoked);
  });
});

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const root = "C:\\protected\\fixture";
const options = {
  skillName: "fixture",
  executable: "scripts/fixture.exe",
  args: ["review"],
  maxReadBytes: 128,
  maxWriteBytes: 128,
};

function fixture(source: string, authority = new AbortController(), probe = source) {
  const attest = vi.fn<SandboxInstalledSkillAttestation["assertCommand"]>();
  const selected = new Set([attest]);
  const finalizeExec = vi.fn();
  const buildExecSpec = vi.fn<SandboxBackendHandle["buildExecSpec"]>(async ({ argv }) => ({
    argv: [process.execPath, "-e", argv?.at(-1) === "verify" ? probe : source],
    env: {},
    stdinMode: "pipe-open",
    finalizeToken: 1,
  }));
  const backend: SandboxBackendHandle = {
    id: "fixture",
    runtimeId: "fixture",
    runtimeLabel: "fixture",
    workdir: root,
    buildExecSpec,
    runShellCommand: vi.fn(),
    finalizeExec,
  };
  const owner = () => authority.signal.throwIfAborted();
  const exchange = bindInstalledSkillExchange(
    backend,
    root,
    { fixture: root },
    new Map([["fixture", attest]]),
    selected,
    authority.signal,
    owner,
  );
  const run: typeof exchange = (options, action) =>
    withPluginExecCall(owner, authority.signal, () => exchange(options, action));
  return { run, exchange, owner, selected, attest, buildExecSpec, finalizeExec };
}

it("supervises a selected installation through literal argv, half-close and process exit", async () => {
  const { run, buildExecSpec, attest, finalizeExec } = fixture(
    "process.stdout.write('request\\n'); process.stdin.once('data', b => process.stdout.write(b)); process.stdin.on('end', () => process.exitCode = 1);",
  );
  let lateRead: (() => Promise<string | null>) | undefined;
  const result = await run(options, async (exchange) => {
    lateRead = exchange.readFrame;
    expect(await exchange.readFrame()).toBe("request");
    await exchange.writeFrame("response");
    expect(await exchange.readFrame()).toBe("response");
    return exchange.finish();
  });
  expect(result).toMatchObject({ code: 1, stderr: "" });
  expect(buildExecSpec).toHaveBeenCalledWith(
    expect.objectContaining({ argv: [root + "\\scripts\\fixture.exe", "review"] }),
  );
  expect(attest).toHaveBeenCalledOnce();
  expect(finalizeExec).toHaveBeenCalledWith({
    status: "completed",
    exitCode: 1,
    timedOut: false,
    token: 1,
  });
  await expect(lateRead!()).rejects.toThrow();
});

it("retains command directories when the supervisor cannot confirm process-tree exit", async () => {
  const supervisor = getProcessSupervisor();
  const acquire = supervisor.acquireScopeCleanup.bind(supervisor);
  const cause = new Error("Process-tree exit is uncertain");
  const waiting = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const authority = new AbortController();
  const spy = vi.spyOn(supervisor, "acquireScopeCleanup").mockImplementation((key, options) => {
    const settle = acquire(key, options);
    return async () => {
      await settle();
      waiting.resolve();
      await release.promise;
      throw cause;
    };
  });
  try {
    const { run, finalizeExec } = fixture("process.stdout.write('done\\n');", authority);
    const pending = run(options, async (exchange) => {
      expect(await exchange.readFrame()).toBe("done");
      return await exchange.finish();
    });
    await waiting.promise;
    authority.abort(new Error("Review deadline expired"));
    expect(cleanupDiagnostic).not.toHaveBeenCalled();
    release.resolve();
    await expect(pending).rejects.toMatchObject({
      message: expect.stringContaining("directories were retained"),
      cause,
    });
    expect(finalizeExec).not.toHaveBeenCalled();
    expect(cleanupDiagnostic).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("directories were retained"),
      expect.objectContaining({ error: cause.message }),
    );
  } finally {
    release.resolve();
    spy.mockRestore();
  }
});

it("checks the exact selected installation before preparing the command", async () => {
  const { run, selected, buildExecSpec } = fixture("");
  await expect(run({ ...options, executable: "../fixture.exe" }, async () => 0)).rejects.toThrow(
    /relative Windows/,
  );
  selected.clear();
  await expect(run(options, async () => 0)).rejects.toThrow(/protected native/);
  expect(buildExecSpec).not.toHaveBeenCalled();
});

it("reclaims a still-running process on caller revocation", async () => {
  const authority = new AbortController();
  const { run, finalizeExec } = fixture(
    "process.stdout.write('ready\\n'); setInterval(() => {}, 1000);",
    authority,
  );
  await expect(
    run(options, async (exchange) => {
      expect(await exchange.readFrame()).toBe("ready");
      const read = exchange.readFrame();
      authority.abort(new Error("authority revoked"));
      await read;
    }),
  ).rejects.toThrow();
  expect(finalizeExec).toHaveBeenCalledWith(
    expect.objectContaining({ status: "failed", token: 1 }),
  );
});

it("refuses factory-time and foreign tool calls before preparing a guest", async () => {
  const { exchange, buildExecSpec } = fixture("");
  await expect(exchange(options, async () => 0)).rejects.toThrow(/its own active tool call/);
  await expect(
    withPluginExecCall({}, undefined, () => exchange(options, async () => 0)),
  ).rejects.toThrow(/its own active tool call/);
  expect(buildExecSpec).not.toHaveBeenCalled();
});

it("reclaims an exchange left running when its invoking tool returns", async () => {
  const { exchange, owner, finalizeExec } = fixture(
    "process.stdout.write('ready\\n'); setInterval(() => {}, 1000);",
  );
  const ready = Promise.withResolvers<void>();
  let stopped: Promise<unknown> | undefined;
  await withPluginExecCall(owner, undefined, async () => {
    stopped = exchange(options, async (session) => {
      expect(await session.readFrame()).toBe("ready");
      ready.resolve();
      await session.readFrame();
    }).catch((error: unknown) => error);
    await ready.promise;
  });
  expect(await stopped).toBeInstanceOf(Error);
  expect(finalizeExec).toHaveBeenCalledWith(
    expect.objectContaining({ status: "failed", token: 1 }),
  );
});

it.each([
  ["process.stdout.write('terminal\\nextra\\n')", /trailing|unconsumed/],
  ["process.stdout.write('terminal\\npartial')", /unterminated|aborted/],
] as const)(
  "rejects trailing or partial output before reporting a settled process",
  async (source, reason) => {
    const { run, finalizeExec } = fixture(source);
    await expect(
      run(options, async (session) => {
        await session.readFrame();
        return session.finish();
      }),
    ).rejects.toThrow(reason);
    expect(finalizeExec).toHaveBeenCalledWith(
      expect.objectContaining({ status: "failed", token: 1 }),
    );
  },
);

const verifiedOptions = { ...options, verify: { args: ["verify"], expectedStdout: "receipt" } };

it("settles the exact finite verifier before starting the same installed executable", async () => {
  const { run, buildExecSpec, attest, finalizeExec } = fixture(
    "process.stdout.write('done\\n')",
    undefined,
    "process.stdout.write('receipt')",
  );
  await run(verifiedOptions, async (channel) => {
    expect(finalizeExec).toHaveBeenCalledTimes(1);
    expect(await channel.readFrame()).toBe("done");
    return channel.finish();
  });
  expect(buildExecSpec.mock.calls.map(([spec]) => spec.argv)).toEqual(
    ["verify", "review"].map((arg) => [root + "\\scripts\\fixture.exe", arg]),
  );
  expect(attest).toHaveBeenCalledTimes(2);
  expect(finalizeExec).toHaveBeenCalledTimes(2);
});

it.each([
  "process.stdout.write('receip')",
  "process.stdout.write('receipt\\n')",
  "process.stdout.write('receipt'); process.exitCode=2",
])(
  "rejects an incomplete token, extra bytes or a nonzero verification exit before review",
  async (probe) => {
    const { run, buildExecSpec, finalizeExec } = fixture("", undefined, probe);
    const action = vi.fn();
    await expect(run(verifiedOptions, action)).rejects.toThrow(/verification failed/);
    expect(action).not.toHaveBeenCalled();
    expect(buildExecSpec).toHaveBeenCalledTimes(1);
    expect(finalizeExec).toHaveBeenCalledWith(expect.objectContaining({ status: "failed" }));
  },
);

it("settles an interrupted installation check before an unresponsive read finishes", async () => {
  const authority = new AbortController();
  const { run, attest, buildExecSpec, finalizeExec } = fixture("", authority);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  attest.mockImplementationOnce(() => {
    started.resolve();
    return release.promise;
  });
  const callback = vi.fn();
  const pending = run(verifiedOptions, callback);
  try {
    await started.promise;
    authority.abort(new Error("Verification deadline expired"));
    await expect(pending).rejects.toThrow("Verification deadline expired");
    expect(finalizeExec).toHaveBeenCalledExactlyOnceWith({
      status: "failed",
      exitCode: null,
      timedOut: false,
      token: 1,
    });
  } finally {
    release.resolve();
    await pending.catch(() => {});
  }
  expect(buildExecSpec).toHaveBeenCalledOnce();
  expect(callback).not.toHaveBeenCalled();
});

it("cancels a live finite verifier that has emitted its token and remains alive on EOF", async () => {
  const marker = path.join(tempDirs.make("skill-verifier-"), "pid");
  const source =
    "process.stdout.write('receipt'); process.stdin.resume(); process.stdin.on('end', () => require('node:fs').writeFileSync(" +
    JSON.stringify(marker) +
    ",String(process.pid))); setInterval(() => {},1000);";
  const authority = new AbortController();
  const { run, buildExecSpec, finalizeExec } = fixture("", authority, source);
  const action = vi.fn();
  const pending = run(verifiedOptions, action);
  try {
    await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 5000 });
    const pid = Number(readFileSync(marker, "utf8"));
    expect(Number.isSafeInteger(pid) && pid > 0).toBe(true);
    process.kill(pid, 0);
    authority.abort(new Error("Receipt verification interrupted"));
    await expect(pending).rejects.toThrow(/interrupted/);
    expect(() => process.kill(pid, 0)).toThrow();
    expect(action).not.toHaveBeenCalled();
    expect(buildExecSpec).toHaveBeenCalledTimes(1);
    expect(finalizeExec).toHaveBeenCalledWith(expect.objectContaining({ status: "failed" }));
  } finally {
    authority.abort();
    await pending.catch(() => {});
  }
});
