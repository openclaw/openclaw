import fs from "node:fs/promises";
import path from "node:path";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { closeOpenClawStateDatabaseAsync } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { racePromiseWithAbortSignal } from "openclaw/plugin-sdk/time-runtime";
import { afterEach, expect, it, vi, type TestContext } from "vitest";
import type { CodexAppServerClient } from "./client.js";
import { createCodexNativeTestState } from "./native-app-server.test-support.js";
import { isJsonObject, type JsonObject } from "./protocol.js";
import {
  createCodexAppServerBindingStore,
  type StoredCodexAppServerBinding,
} from "./session-binding.js";
import { createCodexTestBindingStateStore } from "./session-binding.test-helpers.js";
import { createIsolatedCodexAppServerClient } from "./shared-client.js";
import { startOrResumeThread } from "./thread-lifecycle-run.js";
import {
  createParams,
  resetThreadLifecycleTestFixtures,
} from "./thread-lifecycle.test-fixtures.js";
import {
  listenForNativeResponses,
  nativeAppServerOptions,
  nativeProviderConfig,
  runNativeTurn,
  sendNativeResponse,
} from "./thread-native.test-support.js";

vi.unmock("node:child_process");
afterEach(() => {
  resetThreadLifecycleTestFixtures();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const POLICY_MARKER = "The following thread_policy block replaces earlier OpenClaw";

function countPolicyHandoffs(input: unknown): number {
  if (!Array.isArray(input)) {
    return 0;
  }
  return input.filter(
    (item) =>
      isJsonObject(item) &&
      item.role === "developer" &&
      JSON.stringify(item.content ?? "").includes(POLICY_MARKER),
  ).length;
}

type NativeTriggers = "cron" | "user";

async function createPolicyResendHarness(context: TestContext) {
  const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
    context.onTestFinished(async () => {
      await closeOpenClawStateDatabaseAsync();
      cleanup();
    }),
  );
  const root = await fs.realpath(tempDirs.make("codex-policy-resend-native-"));
  const native = await createCodexNativeTestState(root);
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  vi.stubEnv("HOME", native.env.HOME);
  vi.stubEnv("CODEX_HOME", native.codexHome);
  const captures: JsonObject[] = [];
  const port = await listenForNativeResponses(context, (request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      body += chunk;
    });
    request.on("end", () => {
      if (request.method !== "POST" || request.url !== "/v1/responses") {
        response.writeHead(404).end();
        return;
      }
      captures.push(JSON.parse(body));
      const n = captures.length;
      sendNativeResponse(response, "policy-resend-response-" + n, {
        type: "message",
        role: "assistant",
        id: "policy-resend-answer-" + n,
        content: [{ type: "output_text", text: "NO_NEW_ORDERS" }],
      });
    });
  });
  await fs.writeFile(
    path.join(native.codexHome, "config.toml"),
    nativeProviderConfig(
      "policy-resend-proof",
      port,
      ['sandbox_mode="read-only"', "allow_login_shell=false", "thread_unload_delay_secs=0"],
      ["shell_snapshot=false"],
    ),
  );
  const appServer = { ...nativeAppServerOptions(native), sandbox: "read-only" as const };
  const params = {
    ...createParams(path.join(root, "session.jsonl"), native.cwd),
    agentId: "main",
    agentDir: path.join(root, "agent"),
    modelId: "gpt-5.6-luna",
    disableTools: false,
  };
  const storedBindings = new Map<string, StoredCodexAppServerBinding>();
  const bindingStore = createCodexAppServerBindingStore(
    createCodexTestBindingStateStore(storedBindings),
  );
  let run = 0;
  // Each run uses a fresh app-server client, so every run after the first is a cold resume
  // of the same persistent thread, as after the 30-minute idle release or a restart.
  async function runCold(trigger: NativeTriggers, options: { compactFirst?: boolean } = {}) {
    run += 1;
    const client = await createIsolatedCodexAppServerClient({
      startOptions: appServer.start,
      agentDir: params.agentDir,
      authProfileId: null,
      config: {},
      timeoutMs: 10_000,
    });
    try {
      const thread = await startOrResumeThread({
        bindingStore,
        cwd: native.cwd,
        dynamicTools: [],
        appServer,
        userMcpServersEnabled: false,
        params: { ...params, trigger },
        client,
        signal: AbortSignal.timeout(20_000),
      });
      expect(thread.lifecycle?.action).toBe(run === 1 ? "started" : "resumed");
      if (options.compactFirst) {
        await compactNatively(client, thread.threadId);
      }
      await expect(
        runNativeTurn(client, thread.threadId, `Turn ${run} (${trigger}).`),
      ).resolves.toMatchObject({ status: "completed" });
      return captures.at(-1)?.input;
    } finally {
      await client.closeAndWait();
    }
  }
  return { captures, runCold, storedBindings };
}

async function compactNatively(client: CodexAppServerClient, threadId: string) {
  const completed = createDeferred<void>();
  const remove = client.addNotificationHandler((notification) => {
    if (
      notification.method === "turn/completed" &&
      isJsonObject(notification.params) &&
      notification.params.threadId === threadId
    ) {
      completed.resolve();
    }
  });
  try {
    await client.request("thread/compact/start", { threadId });
    await racePromiseWithAbortSignal(completed.promise, AbortSignal.timeout(15_000));
  } finally {
    remove();
  }
}

function developerTexts(input: unknown): string[] {
  return Array.isArray(input)
    ? input
        .filter((item) => isJsonObject(item) && item.role === "developer")
        .map((item) => JSON.stringify(isJsonObject(item) ? (item.content ?? "") : ""))
    : [];
}

it(
  "does not append another copy of an unchanged thread policy on each cold resume",
  { timeout: 60_000 },
  async (context) => {
    const { runCold } = await createPolicyResendHarness(context);
    // A recurring scheduled job in a person's chat session, then the person's own chat turns,
    // whose policy differs and must still be handed off, then the job again.
    const triggers = ["cron", "cron", "cron", "cron", "user", "user", "cron"] as const;
    const policyCopies: number[] = [];
    const inputChars: number[] = [];
    for (const trigger of triggers) {
      const input = await runCold(trigger);
      policyCopies.push(countPolicyHandoffs(input));
      inputChars.push(JSON.stringify(input).length);
    }
    console.info(
      `[policy-resend] triggers=${JSON.stringify(triggers)} thread_policy copies=${JSON.stringify(policyCopies)} inputChars=${JSON.stringify(inputChars)}`,
    );
    // Unchanged policy adds nothing; each change (cron to chat and back) adds one handoff.
    expect(policyCopies).toEqual([0, 0, 0, 0, 1, 1, 2]);
  },
);

it(
  "keeps the unchanged thread policy visible after native compaction without a new copy",
  { timeout: 60_000 },
  async (context) => {
    const { captures, runCold } = await createPolicyResendHarness(context);
    const first = await runCold("cron");
    // The started thread's own developer message is the policy the binding records.
    const policy = developerTexts(first).toSorted((a, b) => b.length - a.length)[0];
    expect(policy?.length).toBeGreaterThan(1_000);
    const marker = policy!.slice(policy!.length / 2, policy!.length / 2 + 200);
    await runCold("cron");
    const beforeCompaction = captures.length;
    const afterCompaction = await runCold("cron", { compactFirst: true });
    expect(captures.length).toBeGreaterThan(beforeCompaction + 1);
    const later = await runCold("cron");
    for (const input of [afterCompaction, later]) {
      expect(countPolicyHandoffs(input)).toBe(0);
      expect(developerTexts(input).some((text) => text.includes(marker))).toBe(true);
    }
    console.info(
      `[policy-resend] compaction requests=${captures.length - beforeCompaction - 2} policy visible after compaction`,
    );
  },
);

function withoutPolicyFingerprint(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(withoutPolicyFingerprint);
  }
  if (!isJsonObject(value)) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "threadPolicyFingerprint")
      .map(([key, entry]) => [key, withoutPolicyFingerprint(entry)]),
  );
}

it(
  "resumes a thread stored before policy fingerprints with one handoff, then records it",
  { timeout: 60_000 },
  async (context) => {
    const { runCold, storedBindings } = await createPolicyResendHarness(context);
    await runCold("cron");
    // Rewrite the stored record as an older build left it: no policy fingerprint.
    expect(storedBindings.size).toBe(1);
    const [key, current] = [...storedBindings][0]!;
    expect(JSON.stringify(current)).toContain("threadPolicyFingerprint");
    const legacy = withoutPolicyFingerprint(current) as StoredCodexAppServerBinding;
    expect(JSON.stringify(legacy)).not.toContain("threadPolicyFingerprint");
    storedBindings.set(key, legacy);

    const upgraded = await runCold("cron");
    expect(countPolicyHandoffs(upgraded)).toBe(1);
    expect(JSON.stringify(storedBindings.get(key))).toContain("threadPolicyFingerprint");

    const next = await runCold("cron");
    expect(countPolicyHandoffs(next)).toBe(1);
  },
);
