import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { createAgentRegistry, createFileSessionStore } from "acpx/runtime";
import { afterEach, expect, it, vi } from "vitest";
import { AcpxRuntime } from "./runtime.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => fs.rm(directory, { force: true, recursive: true })),
  );
});

async function createCodexProcessRuntime() {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-acpx-elicitation-"));
  temporaryDirectories.push(stateDir);
  const codexAcpPath = createRequire(import.meta.url).resolve("@agentclientprotocol/codex-acp");
  vi.stubEnv("CODEX_PATH", path.resolve("extensions/acpx/test/fixtures/codex-app-server.mjs"));
  return new AcpxRuntime({
    cwd: process.cwd(),
    sessionStore: createFileSessionStore({ stateDir }),
    agentRegistry: createAgentRegistry({
      overrides: { codex: [process.execPath, codexAcpPath] },
    }),
    permissionMode: "deny-all",
    elicitationModes: ["form", "url"],
    timeoutMs: 5_000,
  });
}

it("asks each turn's question in that turn's context, not the one that started the process", async () => {
  const runtime = await createCodexProcessRuntime();
  const turnOwner = new AsyncLocalStorage<string>();
  const askedBy: Array<string | undefined> = [];
  const onElicitation = vi.fn(async () => {
    askedBy.push(turnOwner.getStore());
    return { action: "accept" as const, content: { question: "round-trip" } };
  });
  const runTurn = (requestId: string) =>
    Array.fromAsync(
      runtime.runTurn({ handle, text: "ask", mode: "prompt", requestId, onElicitation }),
    );
  const handle = await turnOwner.run("spawning-turn", () =>
    runtime.ensureSession({
      sessionKey: "agent:elicitation:acp:later-turn",
      agent: "codex",
      mode: "persistent",
    }),
  );

  try {
    await turnOwner.run("spawning-turn", () => runTurn("first-turn"));
    await turnOwner.run("later-turn", () => runTurn("later-turn"));
  } finally {
    await runtime.close({ handle, reason: "test-complete" });
  }

  expect(askedBy).toEqual(["spawning-turn", "later-turn"]);
});

it("round-trips codex-acp request_user_input through real processes without empty answers", async () => {
  const runtime = await createCodexProcessRuntime();
  const handle = await runtime.ensureSession({
    sessionKey: "agent:elicitation:acp:process",
    agent: "codex",
    mode: "oneshot",
  });
  const onElicitation = vi.fn(async (_request, context) => {
    expect(context.requestId).not.toBeUndefined();
    expect(context.signal.aborted).toBe(false);
    return { action: "accept" as const, content: { question: "round-trip" } };
  });
  const text: string[] = [];

  try {
    for await (const event of runtime.runTurn({
      handle,
      text: "ask",
      mode: "prompt",
      requestId: "process-turn",
      onElicitation,
    })) {
      if (event.type === "text_delta") {
        text.push(event.text);
      }
    }
  } finally {
    await runtime.close({ handle, reason: "test-complete" });
  }

  expect(onElicitation).toHaveBeenCalledOnce();
  expect(text.join("")).toContain('"answers":{"question":{"answers":["round-trip"]}}');
  expect(text.join("")).not.toContain('"answers":{}');
});
