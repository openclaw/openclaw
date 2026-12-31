import type { CliBackendPrepareExecutionContext } from "openclaw/plugin-sdk/cli-backend";
import { formatErrorMessageForDisplay } from "openclaw/plugin-sdk/error-runtime";
import { afterEach, expect, it } from "vitest";
import { buildClaudeAgentSdkCliBackend } from "./cli-backend.js";
import type { ClaudeCliSecretInput } from "./cli-process.js";
import {
  createCliTestHarness,
  recordCredentialBuffers,
  waitForProcessExit,
} from "./cli-runtime.test-support.js";

const harness = createCliTestHarness("openclaw-claude-compact-");
const secret = "synthetic-compact-bearer";
afterEach(() => harness.cleanup());

function prepare() {
  const backend = buildClaudeAgentSdkCliBackend({ apiKeyAsAuthToken: true });
  const context: CliBackendPrepareExecutionContext & {
    authCredential: { type: "api_key"; key: string };
  } = {
    workspaceDir: "/tmp",
    provider: "zai",
    modelId: "glm-4.7",
    authCredential: { type: "api_key", key: secret },
  };
  return backend.prepareExecution!(context);
}

it("runs a one-shot compact with provider-owned bearer and erases credential copies", async () => {
  const prepared = await prepare();
  if (!prepared?.executeCompact) {
    throw new Error("Missing native compactor");
  }
  const privatePrepared = prepared as typeof prepared & { secretInput: ClaudeCliSecretInput };
  const buffers = recordCredentialBuffers(privatePrepared.secretInput);
  expect(JSON.stringify(prepared.env)).not.toContain(secret);
  const context = await harness.context(`
    import assert from "node:assert/strict";
    assert.equal(process.env.ANTHROPIC_AUTH_TOKEN, ${JSON.stringify(secret)});
    assert.equal(process.env.CLAUDE_CODE_HOST_AUTH_ENV_VAR, "ANTHROPIC_AUTH_TOKEN");
    assert.equal(process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST, "1");
    process.stdout.write(JSON.stringify({ type: "system", subtype: "compact_boundary", pid: process.pid }));
  `);
  const records = [];
  try {
    for await (const record of prepared.executeCompact(context)) {
      records.push(record);
    }
  } finally {
    await prepared.cleanup?.();
  }
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({ type: "system", subtype: "compact_boundary" });
  await waitForProcessExit([Number(records[0]?.pid)], AbortSignal.timeout(1_000));
  expect(buffers.length).toBeGreaterThan(0);
  expect(buffers.every((buffer) => buffer.every((byte) => byte === 0))).toBe(true);
});

it("rejects nonzero compact exit and redacts provider-owned stderr", async () => {
  const prepared = await prepare();
  if (!prepared?.executeCompact) {
    throw new Error("Missing native compactor");
  }
  const context = await harness.context(`
    process.stderr.write(process.env.ANTHROPIC_AUTH_TOKEN);
    process.stdout.write(JSON.stringify({ type: "system", subtype: "compact_boundary" }) + "\\n");
    process.exitCode = 7;
  `);
  let error: unknown;
  try {
    for await (const record of prepared.executeCompact(context)) {
      expect(record).toMatchObject({ subtype: "compact_boundary" });
    }
  } catch (caught) {
    error = caught;
  } finally {
    await prepared.cleanup?.();
  }
  expect(error).toBeInstanceOf(Error);
  const diagnostic = formatErrorMessageForDisplay(error);
  expect(diagnostic).toContain("code 7");
  expect(diagnostic).toContain("[REDACTED]");
  expect(diagnostic).not.toContain(secret);
});

it.each(["abort", "early-return"] as const)("joins the child on %s", async (mode) => {
  const prepared = await prepare();
  if (!prepared?.executeCompact) {
    throw new Error("Missing native compactor");
  }
  const controller = new AbortController();
  const context = await harness.context(
    `
    process.stdout.write(JSON.stringify({ type: "system", subtype: "status", pid: process.pid }) + "\\n");
    setInterval(() => {}, 1_000);
  `,
    { abortSignal: controller.signal },
  );
  const iterator = prepared.executeCompact(context)[Symbol.asyncIterator]();
  try {
    const first = await iterator.next();
    const pid = Number(first.value?.pid);
    expect(pid).toBeGreaterThan(0);
    if (mode === "abort") {
      controller.abort(new Error("synthetic compact cancellation"));
      await expect(iterator.next()).rejects.toThrow();
    } else {
      await iterator.return?.();
    }
    await waitForProcessExit([pid], AbortSignal.timeout(1_000));
  } finally {
    controller.abort();
    await iterator.return?.();
    await prepared.cleanup?.();
  }
});
