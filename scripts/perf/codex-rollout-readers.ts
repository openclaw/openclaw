// node --expose-gc --import ./scripts/tsx.mjs scripts/perf/codex-rollout-readers.ts counts|allocation|timing [baseline-dir]
// The optional directory holds git-show snapshots of startup-binding.ts and client-workspace-state.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import { Session } from "node:inspector/promises";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { loadavg, tmpdir } from "node:os";
import path from "node:path";
import { createCodexTestBindingStore } from "../../extensions/codex/src/app-server/session-binding.test-helpers.js";
import { startCollectedHeapSampling, sumSampledHeapBytes } from "../lib/heap-sampling.ts";

const [mode = "counts", baseline] = process.argv.slice(2);
assert(mode === "counts" || mode === "allocation" || mode === "timing");
const owners = new Map(
  ["startup-binding.ts", "client-workspace-state.ts"].map((name) => [
    new URL(`../../extensions/codex/src/app-server/${name}`, import.meta.url).href,
    name,
  ]),
);
const hooks = baseline
  ? registerHooks({
      load(url, context, nextLoad) {
        const name = owners.get(url);
        if (!name) {
          return nextLoad(url, context);
        }
        owners.delete(url);
        return {
          format: "module",
          source: stripTypeScriptTypes(readFileSync(path.join(baseline, name), "utf8")),
          shortCircuit: true,
        };
      },
    })
  : undefined;
const { rotateOversizedCodexAppServerStartupBinding } =
  await import("../../extensions/codex/src/app-server/startup-binding.ts");
const { readCodexWorkspaceModelContext, readCodexWorkspaceSessionMeta } =
  await import("../../extensions/codex/src/app-server/client-workspace-state.ts");
hooks?.deregister();
assert(!baseline || owners.size === 0, "Both baseline readers must be loaded");

const threadId = "rollout-bench";
const toolLines = 2_048;
const prefix = '{"timestamp":"rollout-bench",';
const prefixBytes = Buffer.from(prefix);
const line = (type: string, payload: unknown) =>
  `${JSON.stringify({ timestamp: threadId, type, payload })}\n`;
const output = line("response_item", {
  type: "function_call_output",
  call_id: "bench",
  output: "Synthetic output 🦞\n".repeat(744) + "\u001b[0m",
});
const appended =
  output.repeat(8) + line("world_state", { full: false, state: { agents_md: { text: "New." } } });

async function measure(reader: string, phase: string, run: () => Promise<void>, rollout: string) {
  const session = new Session();
  const handle = await fs.open(rollout, "r");
  const methods = Object.getPrototypeOf(handle) as {
    read: (
      this: FileHandle,
      buffer: Uint8Array,
      offset: number,
      length: number,
      position: number,
    ) => Promise<{
      bytesRead: number;
    }>;
  };
  await handle.close();
  const originalRead = methods.read;
  const originalDecode = Buffer.prototype.toString;
  const originalParse = JSON.parse;
  let decodes = 0;
  let parses = 0;
  let bytes = 0;
  if (mode === "counts") {
    methods.read = async function (...args: Parameters<typeof originalRead>) {
      const result = await originalRead.apply(this, args);
      bytes += result.bytesRead;
      return result;
    };
    Buffer.prototype.toString = function (
      this: Buffer,
      encoding?: BufferEncoding,
      start?: number,
      end?: number,
    ) {
      decodes += Number(
        this.subarray(start, (start ?? 0) + prefixBytes.length).equals(prefixBytes),
      );
      return originalDecode.call(this, encoding, start, end);
    };
    JSON.parse = function (source, reviver) {
      parses += Number(typeof source === "string" && source.startsWith(prefix));
      return originalParse(source, reviver);
    };
  } else if (mode === "allocation") {
    globalThis.gc?.();
    await startCollectedHeapSampling(session, 1024);
  }
  const start = performance.now();
  let sampledBytes: number | undefined;
  try {
    await run();
    const elapsedMs = performance.now() - start;
    if (mode === "allocation") {
      const { profile } = await session.post("HeapProfiler.stopSampling");
      sampledBytes = sumSampledHeapBytes(profile.head);
    }
    console.log(
      JSON.stringify({
        revision: baseline ? "baseline" : "candidate",
        mode,
        reader,
        phase,
        toolLines,
        appendedBytes: Buffer.byteLength(appended),
        ...(mode === "counts" ? { decodes, parses, bytes } : {}),
        sampledBytes,
        elapsedMs: mode === "timing" ? elapsedMs : undefined,
        load: loadavg(),
      }),
    );
  } finally {
    methods.read = originalRead;
    Buffer.prototype.toString = originalDecode;
    JSON.parse = originalParse;
    if (mode === "allocation") {
      session.disconnect();
    }
  }
}

const dir = await fs.mkdtemp(path.join(tmpdir(), "openclaw-codex-rollout-bench-"));
try {
  const sessionsRoot = path.join(dir, "sessions");
  const rollout = path.join(sessionsRoot, `rollout-${threadId}.jsonl`);
  const initial =
    line("session_meta", { id: threadId }) +
    line("turn_context", { model: "synthetic" }) +
    line("event_msg", {
      type: "token_count",
      info: { last_token_usage: { total_tokens: 10_000 }, model_context_window: 128_000 },
    }) +
    line("world_state", {
      full: true,
      state: { agents_md: { directory: "/workspace", text: "Old." } },
    }) +
    output.repeat(toolLines);
  await fs.mkdir(sessionsRoot);
  await fs.writeFile(rollout, initial);
  const binding = {
    threadId,
    rolloutPath: rollout,
    cwd: dir,
    model: "synthetic",
    modelProvider: "openai",
  };
  const bindingStore = createCodexTestBindingStore();
  const startup = async () => {
    assert.deepEqual(
      await rotateOversizedCodexAppServerStartupBinding({
        binding,
        bindingStore,
        identity: { kind: "session", agentId: "main", sessionId: threadId },
        agentDir: dir,
        codexHome: dir,
        config: undefined,
      }),
      { binding, startupContextTokens: 128_000 },
    );
  };
  const state = {
    closed: false,
    sessionMetadata: new Map(),
    modelContextScans: new Map(),
    workspaceReferences: new Map(),
  };
  const client = {} as Parameters<typeof readCodexWorkspaceModelContext>[0];
  await readCodexWorkspaceSessionMeta(client, state, sessionsRoot, rollout, threadId, 8);
  let expectedText = "Old.";
  const workspace = async () => {
    assert.deepEqual(
      await readCodexWorkspaceModelContext(client, state, sessionsRoot, rollout, threadId, 8),
      {
        agentsMd: { directory: "/workspace", text: expectedText },
      },
    );
  };
  for (const phase of ["cold", "unchanged", "append"]) {
    if (phase === "append") {
      await fs.appendFile(rollout, appended);
      expectedText = "New.";
    }
    await measure("startup", phase, startup, rollout);
    await measure("workspace", phase, workspace, rollout);
  }
} finally {
  await fs.rm(dir, { recursive: true, force: true });
}
