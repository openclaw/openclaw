import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import type {
  CliBackendLiveSessionCapability,
  CliBackendLiveSessionHandle,
} from "openclaw/plugin-sdk/cli-backend";
import { registerBundledLinuxProcessOwnerFixture } from "openclaw/plugin-sdk/test-env";
import { executeClaudeCli, type ClaudeCliExecuteContext } from "./cli.runtime.js";

const cwd = await mkdtemp(path.join(tmpdir(), "openclaw-claude-retention-"));
const peer = path.join(cwd, "peer.mjs");
const asyncContext = new AsyncLocalStorage<object>();
let handle: CliBackendLiveSessionHandle | undefined;
const capability: CliBackendLiveSessionCapability = {
  fingerprint: "fixture",
  current: () => handle,
  async restart() {},
  register: (next) => {
    handle = next;
  },
  activate() {},
  remove() {
    handle = undefined;
  },
};

async function run(prompt: string) {
  const context: ClaudeCliExecuteContext = {
    command: process.execPath,
    args: [peer],
    cwd,
    env: { PATH: process.env.PATH ?? "", HOME: cwd, TMPDIR: cwd, CLAUDE_CONFIG_DIR: cwd },
    useResume: prompt === "second",
    prompt,
    systemPrompt: "synthetic",
    modelId: "claude-sonnet-4-6",
    timeoutMs: 10_000,
    requestToolPermission: async () => ({ behavior: "deny", message: "fixture" }),
    requestUserInput: async () => ({ status: "cancelled", message: "fixture" }),
    liveSession: capability,
  };
  const store = {};
  const contextRef = new WeakRef(context);
  const storeRef = new WeakRef(store);
  await asyncContext.run(store, async () => {
    let result: unknown;
    for await (const frame of executeClaudeCli(context)) {
      if (frame.type === "result") {
        result = frame.result;
      }
    }
    assert.equal(result, prompt);
  });
  return { contextRef, storeRef };
}

try {
  await registerBundledLinuxProcessOwnerFixture(cwd);
  await writeFile(
    peer,
    `import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
  const record = JSON.parse(line);
  if (record.type === "control_request") {
    console.log(JSON.stringify({
      type: "control_response",
      response: { subtype: "success", request_id: record.request_id, response: {} },
    }));
  } else if (record.type === "user") {
    console.log(JSON.stringify({
      type: "result", subtype: "success", is_error: false, result: record.message.content,
    }));
  }
}`,
  );
  const { contextRef, storeRef } = await run("first");
  const warm = handle;
  assert.equal(warm?.isIdle(), true);
  assert.ok(globalThis.gc);
  for (let attempt = 0; attempt < 12; attempt++) {
    await setImmediate();
    globalThis.gc();
  }
  assert.equal(
    contextRef.deref() === undefined && storeRef.deref() === undefined,
    true,
    `warm transport retained settled turn context=${contextRef.deref() !== undefined} asyncStore=${storeRef.deref() !== undefined}`,
  );
  await run("second");
  assert.equal(handle, warm);
  assert.equal(handle?.isIdle(), true);
} finally {
  try {
    const closing = handle;
    closing?.close("restart");
    await closing?.waitForExit();
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
