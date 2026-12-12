import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  readCodexAppServerBinding,
  testCodexAppServerBindingStore,
  writeCodexAppServerBinding,
} from "./session-binding.test-helpers.js";
import { rotateOversizedCodexAppServerStartupBinding as rotateStartupBindingImpl } from "./startup-binding.js";

function byteLimitConfig(
  maxActiveTranscriptBytes: number | string,
): NonNullable<Parameters<typeof rotateStartupBindingImpl>[0]["config"]> {
  return { agents: { defaults: { compaction: { maxActiveTranscriptBytes } } } };
}

function tokenRecord(
  totalTokens?: number,
  modelContextWindow?: number,
  cumulativeTokens?: number,
  text?: string,
) {
  return JSON.stringify({
    type: "event_msg",
    payload: {
      type: "token_count",
      info: {
        ...(totalTokens === undefined ? {} : { last_token_usage: { total_tokens: totalTokens } }),
        ...(cumulativeTokens === undefined
          ? {}
          : { total_token_usage: { total_tokens: cumulativeTokens } }),
        model_context_window: modelContextWindow,
      },
      ...(text === undefined ? {} : { text }),
    },
  });
}

let tempDir: string;
let sessionFile: string;
let workspaceDir: string;
let agentDir: string;
let rolloutDir: string;
let rolloutPath: string;

beforeEach(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-codex-startup-binding-"));
  sessionFile = path.join(tempDir, "session.jsonl");
  workspaceDir = path.join(tempDir, "workspace");
  agentDir = path.join(tempDir, "agent");
  rolloutDir = path.join(agentDir, "codex-home", "sessions");
  rolloutPath = path.join(rolloutDir, "rollout-thread-existing.jsonl");
  await fs.mkdir(rolloutDir, { recursive: true });
});

async function resolveBinding(
  overrides: Partial<Parameters<typeof rotateStartupBindingImpl>[0]> = {},
) {
  return rotateStartupBindingImpl({
    binding: await readCodexAppServerBinding(sessionFile),
    bindingStore: testCodexAppServerBindingStore,
    identity: { kind: "session", agentId: "main", sessionId: sessionFile },
    agentDir,
    config: undefined,
    ...overrides,
  });
}

async function rotateBinding(overrides: Parameters<typeof resolveBinding>[0] = {}) {
  return (await resolveBinding(overrides)).binding;
}

async function expectPredecessorRetained(overrides: Parameters<typeof resolveBinding>[0] = {}) {
  const resolution = await resolveBinding(overrides);
  expect(resolution.binding).toBeUndefined();
  const savedBinding = await readCodexAppServerBinding(sessionFile);
  expect(savedBinding?.threadId).toBe("thread-existing");
  expect(resolution.replacementPredecessor).toEqual(savedBinding);
}

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(tempDir, { recursive: true, force: true });
});

async function writeExistingBinding(
  overrides: Partial<Parameters<typeof writeCodexAppServerBinding>[1]> = {},
) {
  await writeCodexAppServerBinding(sessionFile, {
    threadId: "thread-existing",
    cwd: workspaceDir,
    model: "gpt-5.4-codex",
    modelProvider: "openai",
    ...overrides,
  });
}

async function writeRollout(records: string | string[]) {
  await fs.writeFile(rolloutPath, Array.isArray(records) ? records.join("\n") : records);
}

it.each(["expected", "ordinary", "revoked"])(
  "handles preserve-only token pressure with %s authority",
  async (authority) => {
    await writeExistingBinding({ preserveNativeModel: true });
    const before = await readCodexAppServerBinding(sessionFile);
    await writeRollout(tokenRecord(120_000, 128_000) + "\n");
    const operation = rotateBinding({
      binding: before,
      expectedSessionRuntimeOwnership:
        authority === "expected" ? { model: "native", auth: "host" } : undefined,
      ...(authority === "revoked"
        ? {
            assertCurrent: () => {
              throw new Error("startup generation is no longer current");
            },
          }
        : {}),
    });

    if (authority !== "ordinary") {
      await expect(operation).rejects.toMatchObject(
        authority === "expected"
          ? { name: "AgentHarnessPreflightError" }
          : { message: "startup generation is no longer current" },
      );
      await expect(readCodexAppServerBinding(sessionFile)).resolves.toEqual(before);
    } else {
      // The pressure path hands the saved binding to the replacement owner (#172232).
      await expect(operation).resolves.toBeUndefined();
      await expect(readCodexAppServerBinding(sessionFile)).resolves.toEqual(before);
    }
  },
);

it.each([200_000, 16 * 1024 * 1024 + 1])(
  "reads a %i-byte rollout directly without directory discovery",
  async (offset) => {
    const snapshot = Buffer.from(`\n${tokenRecord(120_000, 128_000)}\n`);
    const handle = await fs.open(rolloutPath, "w");
    try {
      await handle.truncate(offset);
      await handle.write(snapshot, 0, snapshot.byteLength, offset);
    } finally {
      await handle.close();
    }
    await writeExistingBinding({ rolloutPath });
    const readDirectories = vi.spyOn(fs, "readdir");
    await expectPredecessorRetained();
    expect(readDirectories).not.toHaveBeenCalled();
  },
);

it("fills short filesystem reads before advancing the rollout tail cursor", async () => {
  await writeRollout([
    JSON.stringify({ payload: { type: "agent_message", text: "x".repeat(80_000) } }),
    tokenRecord(120_000, 128_000),
    "",
  ]);
  await writeExistingBinding({ rolloutPath });
  const openFile = fs.open.bind(fs);
  vi.spyOn(fs, "open").mockImplementation(async (file, flags, mode) => {
    const handle = await openFile(file, flags, mode);
    return new Proxy(handle, {
      get(target, property) {
        if (property === "read") {
          return (buffer: Uint8Array, offset: number, length: number, position: number) => {
            return target.read(buffer, offset, Math.min(length, 8_192), position);
          };
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  });

  const binding = await rotateBinding();

  expect(binding).toBeUndefined();
});

it.each([
  { boundary: 0, eol: "\n", suffix: "" },
  { boundary: 65_535, eol: "\r\n", suffix: "\r\n" },
])("reads older windows across byte $boundary", async ({ boundary, eol, suffix }) => {
  const latest = tokenRecord(120_000, undefined, undefined, "🦞€".repeat(12_000));
  const afterBoundary = `{malformed${eol}${latest}${suffix}`;
  const padding =
    (2 * 65_536 - boundary - 1 - (Buffer.byteLength(afterBoundary) % 65_536)) % 65_536;
  const older = tokenRecord(undefined, 128_000);
  const contents = Buffer.from(older + eol + "x".repeat(padding) + afterBoundary);
  const newlineOffset = Buffer.byteLength(older) + eol.length - 1;
  expect((newlineOffset - (contents.length % 65_536) + 65_536) % 65_536).toBe(boundary);
  await fs.writeFile(rolloutPath, contents);
  await writeExistingBinding({ rolloutPath, cwd: tempDir });

  const binding = await rotateBinding();

  expect(binding).toBeUndefined();
});

it.each([
  { name: "small native window", records: [tokenRecord(100, 16_000)] },
  {
    name: "current before cumulative usage",
    records: [tokenRecord(12_000, undefined, 300_000)],
    maxBytes: "1mb",
  },
  {
    name: "large native window",
    records: [tokenRecord(300_000, 1_050_000)],
    maxBytes: "1mb",
    expectedContextTokens: 1_050_000,
  },
  {
    name: "large saved rollout after native compaction",
    records: [
      tokenRecord(120_000, 128_000),
      JSON.stringify({ type: "response_item", payload: { text: "x".repeat(2_100_000) } }),
      JSON.stringify({
        type: "compacted",
        payload: { message: "summary", replacement_history: [] },
      }),
      tokenRecord(12_000, 128_000, 500_000),
    ],
    maxBytes: "2mb",
    expectedContextTokens: 128_000,
  },
  {
    name: "materialized supervised native thread",
    records: [tokenRecord(120_000, 128_000)],
    maxBytes: "1b",
    projectedTurnTokens: 999_999,
    binding: {
      connectionScope: "supervision" as const,
      supervisionSourceThreadId: "thread-source",
      preserveNativeModel: true as const,
      conversationSourceTransferComplete: true as const,
    },
  },
])("preserves the binding with $name", async (scenario) => {
  await writeExistingBinding({ dynamicToolsFingerprint: "[]", ...scenario.binding });
  await writeRollout([...scenario.records, ""]);
  const resolution = await resolveBinding({
    config: scenario.maxBytes ? byteLimitConfig(scenario.maxBytes) : undefined,
    projectedTurnTokens: scenario.projectedTurnTokens,
  });
  expect(resolution).toMatchObject({
    binding: { threadId: "thread-existing", ...scenario.binding },
    ...(scenario.expectedContextTokens
      ? { startupContextTokens: scenario.expectedContextTokens }
      : {}),
  });
  await expect(readCodexAppServerBinding(sessionFile)).resolves.toMatchObject({
    threadId: "thread-existing",
    ...scenario.binding,
  });
});

it.each(["outside file", "file symlink", "parent symlink"] as const)(
  "rejects a stored rollout through an %s and discovers the safe file",
  async (escape) => {
    const outsideDir = path.join(tempDir, "outside");
    const outsidePath = path.join(outsideDir, "rollout-thread-existing.jsonl");
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.writeFile(outsidePath, tokenRecord(12_000, 128_000));
    await fs.writeFile(rolloutPath, tokenRecord(120_000, 128_000));
    let storedPath = outsidePath;
    if (escape === "file symlink") {
      storedPath = path.join(rolloutDir, "symlink-rollout-thread-existing.jsonl");
      await fs.symlink(outsidePath, storedPath);
    } else if (escape === "parent symlink") {
      const redirectedDir = path.join(rolloutDir, "redirect");
      await fs.symlink(outsideDir, redirectedDir, "dir");
      storedPath = path.join(redirectedDir, "rollout-thread-existing.jsonl");
    }
    await writeExistingBinding({ rolloutPath: storedPath });
    const stat = vi.spyOn(fs, "stat");
    const readDirectories = vi.spyOn(fs, "readdir");
    expect(await rotateBinding({ config: byteLimitConfig("1k") })).toBeUndefined();
    if (escape === "outside file") {
      expect(stat.mock.calls.filter(([file]) => file === outsidePath)).toHaveLength(0);
    }
    expect(readDirectories).toHaveBeenCalled();
  },
);

it("honors custom Codex home rollout files for native token pressure", async () => {
  const codexHome = path.join(tempDir, "custom-codex-home");
  await writeExistingBinding({ dynamicToolsFingerprint: "[]" });
  rolloutDir = path.join(codexHome, "sessions");
  await fs.mkdir(rolloutDir, { recursive: true });
  await fs.writeFile(
    path.join(rolloutDir, "rollout-thread-existing.jsonl"),
    tokenRecord(120_000, 128_000),
  );

  await expectPredecessorRetained({ codexHome, config: byteLimitConfig(1_000) });
});

it("includes projected turn tokens in the native rollout pressure check", async () => {
  await writeExistingBinding({ dynamicToolsFingerprint: "[]" });
  await writeRollout(`${tokenRecord(220_000, 258_400)}\n`);

  await expectPredecessorRetained({ projectedTurnTokens: 30_000 });
});

it("decodes candidate lines only, including late and Unicode-escaped discriminants", async () => {
  await writeExistingBinding({ rolloutPath });
  const output = JSON.stringify({
    type: "response_item",
    payload: { output: "x".repeat(150_000) + "\u001b[0m" },
  });
  const tokens = String.raw`{"payload":{"info":{"total_token_usage":{"totalTokens":9000},"modelContextWindow":128000},"typ\u0065":"token\u005fcount"}}`;
  const newTurn = String.raw`{"payload":{"model":"other"},"typ\u0065":"turn_contex\u0074"}`;
  await writeRollout([
    tokens,
    output,
    '{"type":"response_item","payload":{"example":{"type":"token_count","info":{"model_context_window":16000}},"nested":{"type":"turn_context"}}}',
    '{"payload":{"type":"token_count","info":null}}',
    '{"payload":{"type":"token_count",',
    "",
  ]);
  const decode = vi.spyOn(Buffer.prototype, "toString");

  await expect(resolveBinding()).resolves.toMatchObject({ startupContextTokens: 128_000 });
  expect(decode.mock.contexts.some((buffer: Buffer) => buffer.length === output.length)).toBe(
    false,
  );

  await fs.appendFile(rolloutPath, `${newTurn}\n`);
  await expect(resolveBinding()).resolves.not.toHaveProperty("startupContextTokens");
});

it("reuses the committed snapshot and rechecks an unterminated tail, truncation, and replacement", async () => {
  await writeExistingBinding({ rolloutPath });
  const original = tokenRecord(10_000, 128_000, undefined, "original snapshot");
  await writeRollout(`${original}\n`);
  await expect(resolveBinding()).resolves.toMatchObject({ startupContextTokens: 128_000 });
  const decode = vi.spyOn(Buffer.prototype, "toString");

  // The same thread ID under another rollout path has its own checkpoint.
  const alternate = path.join(rolloutDir, "alternate-thread-existing.jsonl");
  await fs.writeFile(alternate, `${tokenRecord(10_000, 32_000)}\n`);
  await writeExistingBinding({ rolloutPath: alternate });
  await expect(resolveBinding()).resolves.toMatchObject({ startupContextTokens: 32_000 });
  await writeExistingBinding({ rolloutPath });
  await expect(resolveBinding()).resolves.toMatchObject({ startupContextTokens: 128_000 });
  await fs.appendFile(rolloutPath, tokenRecord(undefined, 96_000));
  await expect(resolveBinding()).resolves.toMatchObject({ startupContextTokens: 96_000 });
  await fs.appendFile(rolloutPath, "invalidates the unterminated line\n");
  await expect(resolveBinding()).resolves.toMatchObject({ startupContextTokens: 128_000 });
  expect(decode.mock.results.some(({ value }) => value === original)).toBe(false);

  await writeRollout(`${tokenRecord(10_000, 64_000)}\n`);
  await expect(resolveBinding()).resolves.toMatchObject({ startupContextTokens: 64_000 });
  const replacement = `${rolloutPath}.replacement`;
  await fs.writeFile(replacement, `${tokenRecord(10_000, 48_000, undefined, "x".repeat(500))}\n`);
  await fs.rename(replacement, rolloutPath);
  await expect(resolveBinding()).resolves.toMatchObject({ startupContextTokens: 48_000 });
});
