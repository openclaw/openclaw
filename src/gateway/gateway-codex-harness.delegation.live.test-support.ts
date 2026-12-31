import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { bundledPluginFileAt } from "openclaw/plugin-sdk/test-fixtures";
import { expect } from "vitest";
import { z } from "zod";
import type {
  EventFrame,
  SessionsResolveResult,
} from "../../packages/gateway-protocol/src/index.js";
import {
  finalizeManagedChild,
  loadManagedChildSpawner,
} from "../../scripts/lib/managed-child-process.mts";
import { assertGatewayAgentsAdmitted } from "../../test/helpers/gateway-agent-admission.js";
import { withCodexNativeThreadReader } from "../../test/helpers/gateway-codex-harness-native-subagent.js";
import {
  createCodexHarnessLiveInstance,
  createCodexHarnessWorkspace as createLiveWorkspace,
  parseCodexHarnessModelKey as parseModelKey,
  extractAssistantTexts,
} from "../../test/helpers/gateway-codex-harness.js";
import {
  normalizeAcceptedSessionSpawnResult,
  type AcceptedSessionSpawn,
} from "../agents/accepted-session-spawn.js";
import { redactSensitiveText } from "../logging/redact.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { extractFirstTextBlock } from "../shared/chat-message-content.js";
import type { GatewayClient } from "./client.js";
import {
  connectTestGatewayClient,
  ensurePairedTestGatewayClientIdentity,
} from "./gateway-cli-backend.live-helpers.js";
import { extractPayloadText } from "./test-helpers.agent-results.js";

type AuthMode = "api-key" | "codex-auth";
type Command = (params: {
  client: GatewayClient;
  events: EventFrame[];
  sessionKey: string;
  command: string;
  expectedText: string | string[];
}) => Promise<string>;
type Log = (step: string, details?: Record<string, unknown>) => void;
type ParentRun = {
  runId: string;
  yielded: boolean;
  acceptedSessionSpawns?: AcceptedSessionSpawn[];
};

export async function verifyManagedCodexDelegation(params: {
  client: GatewayClient;
  sessionKey: string;
  runParent: (message: string) => Promise<ParentRun>;
  timeoutMs: number;
}): Promise<void> {
  const label = `bridge-${randomBytes(4).toString("hex")}`;
  const parent = await params.runParent(
    [
      `Use sessions_spawn exactly once with label ${label}, mode run, and cleanup keep.`,
      "Ask the child to choose a fresh UUID and reply with just that UUID.",
      "Wait for the child's result, then reply with just the UUID it returned. Do not generate it yourself.",
    ].join("\n"),
  );
  const history = async (sessionKey: string) =>
    (
      await params.client.request<{ messages: unknown[] }>("chat.history", {
        sessionKey,
        limit: 30,
      })
    ).messages;
  const readSpawnReceipts = async () => {
    const messages = (await history(params.sessionKey)).map(asOptionalRecord);
    const promptIndex = messages.findLastIndex(
      (entry) => entry?.role === "user" && extractFirstTextBlock(entry)?.includes(label),
    );
    if (promptIndex < 0) {
      return [];
    }
    return messages.slice(promptIndex + 1).flatMap((entry) => {
      if (entry?.role !== "toolResult" || entry.toolName !== "sessions_spawn") {
        return [];
      }
      const text = extractFirstTextBlock(entry);
      if (!text) {
        return [];
      }
      try {
        const receipt = normalizeAcceptedSessionSpawnResult({ details: JSON.parse(text) });
        return receipt ? [receipt] : [];
      } catch {
        return [];
      }
    });
  };
  const deadline = Date.now() + params.timeoutMs;
  let receipts = parent.acceptedSessionSpawns ?? [];
  if (parent.yielded && receipts.length === 0) {
    await expect
      .poll(
        async () => {
          receipts = await readSpawnReceipts();
          return receipts.length;
        },
        {
          message: `No accepted sessions_spawn receipt for yielded parent run ${parent.runId} (expected label ${label})`,
          timeout: params.timeoutMs,
          interval: 1_000,
        },
      )
      .toBeGreaterThan(0);
  }
  let childKey: string;
  try {
    const child = await params.client.request<SessionsResolveResult>("sessions.resolve", {
      label,
      spawnedBy: params.sessionKey,
    });
    if (!child.ok) {
      throw new Error("sessions.resolve did not return a unique child");
    }
    childKey = child.key;
  } catch (cause) {
    const spawnEvidence = (
      receipts.length ? receipts : await readSpawnReceipts().catch(() => [])
    ).map(({ runId, childSessionKey, label: spawnLabel }) => ({
      runId,
      childSessionKey,
      label: spawnLabel ?? null,
    }));
    const childRows = await Promise.all(
      spawnEvidence.map(async ({ childSessionKey: key }) => {
        try {
          const { session } = await params.client.request<{
            session: { label?: string; spawnedBy?: string } | null;
          }>("sessions.describe", { key });
          return session
            ? { key, label: session.label ?? null, spawnedBy: session.spawnedBy ?? null }
            : { key, missing: true };
        } catch (error) {
          return { key, describeError: String(error) };
        }
      }),
    );
    throw new Error(
      `Could not resolve managed child label ${label} spawned by ${params.sessionKey} for parent run ${parent.runId}; accepted spawns: ${JSON.stringify(spawnEvidence)}; child rows: ${JSON.stringify(childRows)}; resolver error: ${String(cause)}`,
      { cause },
    );
  }
  expect(childKey).toContain(":subagent:");
  const replies = async (sessionKey: string) =>
    extractAssistantTexts(await history(sessionKey)).map((text) => text.trim());
  await expect
    .poll(
      async () => {
        const [childReplies, parentReplies] = await Promise.all([
          replies(childKey),
          replies(params.sessionKey),
        ]);
        return childReplies.some(
          (text) =>
            /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu.test(text) &&
            parentReplies.includes(text),
        );
      },
      { timeout: Math.max(1, deadline - Date.now()), interval: 1_000 },
    )
    .toBe(true);
}

async function prepareNativeHome(
  instance: Awaited<ReturnType<typeof createCodexHarnessLiveInstance>>,
  authMode: AuthMode,
  timeoutMs: number,
) {
  const codexPackage = bundledPluginFileAt(
    path.resolve(import.meta.dirname, "../.."),
    "codex",
    "package.json",
  );
  const codex = createRequire(codexPackage).resolve("@openai/codex/bin/codex.js");
  const cwd = instance.state.workspaceDir;
  const codexHome = path.join(instance.state.agentDir("dev"), "codex-home");
  await fs.mkdir(codexHome, { recursive: true, mode: 0o700 });
  if (authMode === "codex-auth") {
    const stagedHome = instance.env.CODEX_HOME ?? path.join(os.homedir(), ".codex");
    await fs.copyFile(
      path.join(stagedHome, "auth.json"),
      path.join(codexHome, "auth.json"),
      fs.constants.COPYFILE_EXCL,
    );
  }
  instance.env.CODEX_HOME = codexHome;
  instance.env.HOME = instance.state.root;
  instance.env.USERPROFILE = instance.state.root;
  const nativeOptions = {
    cwd,
    baseEnv: {
      PATH: instance.env.PATH,
      HOME: instance.state.root,
      USERPROFILE: instance.state.root,
      TMPDIR: instance.env.TMPDIR,
      CODEX_HOME: codexHome,
    },
    timeoutMs,
    killProcessTree: true,
  };
  if (authMode === "api-key") {
    const apiKey = instance.env.OPENAI_API_KEY?.trim();
    if (!apiKey) {
      throw new Error("Native takeover proof requires the live API key");
    }
    const login = await runCommandWithTimeout(
      [process.execPath, codex, "login", "--with-api-key"],
      { ...nativeOptions, input: apiKey + "\n" },
    );
    expect(login.code).toBe(0);
  }
  return { codex, cwd, codexHome, nativeOptions };
}

async function seedNativeChildResults(params: {
  instance: Awaited<ReturnType<typeof createCodexHarnessLiveInstance>>;
  nativeHome: Awaited<ReturnType<typeof prepareNativeHome>>;
  modelKey: string;
  parentId: string;
  thinking: string;
  timeoutMs: number;
}) {
  const {
    instance,
    modelKey,
    nativeHome: { codex, cwd, codexHome, nativeOptions },
  } = params;
  const token = randomBytes(4).toString("hex");
  const results = [`FIRST-${token}`, `SECOND-${token}`];
  const seed = await runCommandWithTimeout(
    [
      process.execPath,
      codex,
      "exec",
      "--json",
      "--skip-git-repo-check",
      "--sandbox",
      "read-only",
      "--model",
      parseModelKey(modelKey).modelId,
      "-c",
      "features.multi_agent_v2=true",
      ...(params.thinking === "off"
        ? []
        : ["-c", `model_reasoning_effort=${JSON.stringify(params.thinking)}`]),
      "-c",
      'model_provider="openai"',
      "resume",
      params.parentId,
      [
        `Use native spawn_agent, not sessions_spawn. Spawn one native child to reply exactly ${results[0]}. Wait for its reply.`,
        `Give that same child a second assignment to reply exactly ${results[1]}. Wait for its reply.`,
        "Do not spawn another child. Reply with its two results separated by a space.",
      ].join("\n"),
    ],
    {
      ...nativeOptions,
      // The prompt is in argv; close stdin so Codex does not wait for extra context.
      input: "",
      baseEnv: { ...nativeOptions.baseEnv, CODEX_API_KEY: instance.env.OPENAI_API_KEY },
    },
  );
  expect(seed.code, redactSensitiveText(seed.stderr)).toBe(0);
  const parentId = seed.stdout
    .trim()
    .split("\n")
    .map((line) => asOptionalRecord(JSON.parse(line)))
    .find((event) => event?.type === "thread.started")?.thread_id;
  expect(parentId).toBe(params.parentId);
  return {
    results,
    reader: {
      command: process.execPath,
      args: [codex, "app-server", "--listen", "stdio://"],
      codexHome,
      stateDir: instance.stateDir,
      cwd,
      env: instance.env,
      requestTimeoutMs: params.timeoutMs,
    },
  };
}

async function verifyNativeChildTakeoverRefusal(params: {
  client: GatewayClient;
  events: EventFrame[];
  sessionKey: string;
  parentId: string;
  command: Command;
  timeoutMs: number;
  log: Log;
  seed: Awaited<ReturnType<typeof seedNativeChildResults>>;
}) {
  const {
    client,
    events,
    sessionKey,
    parentId,
    seed: { results, reader },
  } = params;
  await withCodexNativeThreadReader(reader, async (read) => {
    const readTurns = async (id: string, parentThreadId?: string) => {
      const { thread } = z
        .object({
          thread: z.object({
            id: z.literal(id),
            ...(parentThreadId ? { parentThreadId: z.literal(parentThreadId) } : {}),
            turns: z.array(
              z.looseObject({
                id: z.string(),
                status: z.string(),
                items: z.array(z.looseObject({ type: z.string() })),
              }),
            ),
          }),
        })
        .parse(await read(id));
      return thread.turns;
    };
    const parentTurns = await readTurns(parentId);
    const starts = parentTurns
      .flatMap((turn) => turn.items)
      .filter((item) => item.type === "subAgentActivity" && item.kind === "started");
    expect(starts).toHaveLength(1);
    const childId = starts[0]?.agentThreadId;
    if (typeof childId !== "string") {
      throw new Error("Native parent did not record a V2 child ID");
    }
    const childTurns = await readTurns(childId, parentId);
    const assignments = results.map((text) =>
      childTurns.find(
        (turn) =>
          turn.status === "completed" &&
          turn.items.some((item) => item.type === "agentMessage" && item.text === text),
      ),
    );
    expect(assignments).toEqual(
      results.map(() => expect.objectContaining({ id: expect.any(String) })),
    );
    expect(assignments[0]?.id).not.toBe(assignments[1]?.id);
    const parentResult = parentTurns.find(
      (turn) =>
        turn.status === "completed" &&
        turn.items.some((item) => item.type === "agentMessage" && item.text === results.join(" ")),
    );
    expect(
      parentResult,
      "the native parent must have received both completed assignments",
    ).toBeDefined();
    await params.command({
      client,
      events,
      sessionKey,
      command: `/codex resume ${childId}`,
      expectedText: [
        `Codex thread ${childId} is controlled by its parent and cannot accept direct input`,
        "cannot resume an unloaded multi-agent v2 sub-agent through its parent; resume the parent first, or use thread/read to inspect it",
      ],
    });
    await params.command({
      client,
      events,
      sessionKey,
      command: "/codex review Check only AGENTS.md for spelling errors.",
      expectedText: `Started Codex review with custom instructions for thread ${parentId}.`,
    });
    await expect
      .poll(
        async () => {
          const turns = await readTurns(parentId);
          expect(turns).toContainEqual(parentResult);
          return turns.some(
            (turn) =>
              !parentTurns.some((prior) => prior.id === turn.id) &&
              turn.status === "completed" &&
              turn.items.some((item) => item.type === "exitedReviewMode"),
          );
        },
        { timeout: params.timeoutMs, interval: 1_000 },
      )
      .toBe(true);
    expect(await readTurns(childId, parentId)).toEqual(expect.arrayContaining(assignments));
    params.log("native-child-takeover:refused", {
      parentId,
      childId,
      retainedAssignments: assignments.length,
    });
  });
}

export function resolveNativeTakeoverSelection(
  requested: string,
  supportedEfforts: ReadonlyMap<string, readonly string[]>,
  resolveEffort: (modelId: string) => string | null,
) {
  const modelKey = requested === "openai/gpt-5.6-luna" ? "openai/gpt-5.6-sol" : requested;
  const { modelId } = parseModelKey(modelKey);
  const expectedEffort =
    supportedEfforts.has(modelId) || process.env.OPENCLAW_LIVE_CODEX_HARNESS_EXPECTED_EFFORT?.trim()
      ? resolveEffort(modelId)
      : undefined;
  return { modelKey, expectedEffort };
}

export async function runNativeChildTakeoverProbe({
  modelKey,
  expectedEffort,
  authMode,
  timeoutMs,
  thinking,
  configure,
  connectTimeoutMs,
  caps,
  command,
  log,
}: {
  modelKey: string;
  expectedEffort: string | null | undefined;
  authMode: AuthMode;
  timeoutMs: number;
  thinking: string;
  connectTimeoutMs: number;
  caps: string[];
  command: Command;
  log: Log;
  configure: (config: {
    configPath: string;
    port: number;
    workspace: string;
    modelKey: string;
    token: string;
    compactionMode: { kind: "off" };
    nativeControl?: { transport: "unix"; url: string; homeScope: "user" };
  }) => Promise<void>;
}) {
  const token = `test-${randomUUID()}`;
  const instance = await createCodexHarnessLiveInstance(token, authMode);
  let client: GatewayClient | undefined;
  const events: EventFrame[] = [];
  let stopNativeServer: (() => Promise<void>) | undefined;
  try {
    instance.state.applyEnv();
    const workspace = instance.state.workspaceDir;
    await createLiveWorkspace(workspace);
    const config = {
      configPath: instance.configPath,
      port: instance.port,
      workspace,
      modelKey,
      token,
      compactionMode: { kind: "off" as const },
    };
    const nativeHome = await prepareNativeHome(instance, authMode, timeoutMs);
    const socket = instance.state.path("codex.sock");
    const url = `unix://${socket}`;
    await configure({ ...config, nativeControl: { transport: "unix", url, homeScope: "user" } });
    const spawn = await loadManagedChildSpawner();
    const startNativeServer = async () => {
      const child = spawn(process.execPath, [nativeHome.codex, "app-server", "--listen", url], {
        cwd: workspace,
        env: nativeHome.nativeOptions.baseEnv,
        stdio: "ignore",
        detached: process.platform !== "win32",
      });
      stopNativeServer = async () => {
        await finalizeManagedChild(child, "SIGTERM", {
          platform: process.platform,
          runTaskkill: spawnSync,
        });
        await fs.rm(socket, { force: true });
      };
      await expect
        .poll(async () => (await fs.stat(socket).catch(() => undefined))?.isSocket(), {
          timeout: connectTimeoutMs,
        })
        .toBe(true);
    };
    const deviceIdentity = await ensurePairedTestGatewayClientIdentity({
      displayName: "vitest-native-child-takeover",
    });
    const connect = async () => {
      await startNativeServer();
      await instance.startGateway();
      return connectTestGatewayClient({
        url: instance.url,
        token,
        deviceIdentity,
        timeoutMs: connectTimeoutMs,
        requestTimeoutMs: timeoutMs,
        caps,
        onEvent: (event) => events.push(event),
      });
    };
    client = await connect();
    const sessionKey = "agent:dev:live-native-child-takeover";
    await assertGatewayAgentsAdmitted(client, ["dev"]);
    await command({
      client,
      events,
      sessionKey,
      command: `/model ${modelKey} --runtime codex`,
      expectedText: "Runtime set to codex",
    });
    const { provider, modelId } = parseModelKey(modelKey);
    const sendParentTurn = async (active: GatewayClient, reply: string, initial = false) => {
      const runId = randomUUID();
      const result = await active.request(
        "agent",
        { sessionKey, idempotencyKey: runId, message: `Reply exactly ${reply} and nothing else.` },
        { expectFinal: true, timeoutMs },
      );
      expect(result.status).toBe("ok");
      expect(extractPayloadText(result.result).trim()).toBe(reply);
      const lifecycle = events
        .filter((event) => event.event === "agent")
        .map((event) => asOptionalRecord(event.payload))
        .filter((event) => event?.runId === runId && event.stream === "codex_app_server.lifecycle")
        .map((event) => asOptionalRecord(event?.data));
      if (initial) {
        const selection = await active.request<{ sessions: unknown[] }>("sessions.list", {
          includeGlobal: true,
          limit: 200,
        });
        expect(selection.sessions).toContainEqual(
          expect.objectContaining({
            key: sessionKey,
            modelProvider: provider,
            model: modelId,
            agentRuntime: expect.objectContaining({ id: "codex" }),
          }),
        );
        const start = lifecycle.find((data) => data?.phase === "turn_starting");
        expect(start?.model).toBe(modelId);
        if (expectedEffort !== undefined) {
          expect(start?.effort ?? null).toBe(expectedEffort);
        }
        expect(start?.collaborationEffort ?? null).toBe(start?.effort ?? null);
      }
      const parentId = lifecycle.find((data) => data?.phase === "thread_ready")?.threadId;
      if (typeof parentId !== "string") {
        throw new Error("No native Gateway parent was observed");
      }
      return parentId;
    };
    const replies = async (active: GatewayClient) => {
      const history = await active.request<{ messages: unknown[] }>("chat.history", {
        sessionKey,
        limit: 100,
      });
      return extractAssistantTexts(history.messages).map((text) => text.trim());
    };
    const nonce = randomBytes(4).toString("hex");
    const first = `PARENT-FIRST-${nonce}`;
    const second = `PARENT-SECOND-${nonce}`;
    const parentId = await sendParentTurn(client, first, true);
    expect(await sendParentTurn(client, second)).toBe(parentId);
    const earlierReplies = await replies(client);
    expect(earlierReplies).toEqual(expect.arrayContaining([first, second]));
    await client.stopAndWait();
    await instance.stopGateway();
    await stopNativeServer?.();
    stopNativeServer = undefined;
    const seed = await seedNativeChildResults({
      instance,
      modelKey,
      parentId,
      nativeHome,
      timeoutMs,
      thinking,
    });
    client = await connect();
    await command({
      client,
      events,
      sessionKey,
      command: `/codex resume ${parentId}`,
      expectedText: `Attached this OpenClaw session to Codex thread ${parentId}`,
    });
    await verifyNativeChildTakeoverRefusal({
      client,
      events,
      sessionKey,
      parentId,
      seed,
      command,
      timeoutMs,
      log,
    });
    const after = `PARENT-AFTER-${nonce}`;
    expect(
      await sendParentTurn(client, after),
      "normal post-refusal turn must use the original parent",
    ).toBe(parentId);
    const retained = await replies(client);
    expect(retained).toContain(after);
    expect(retained, "earlier assistant replies must survive in Gateway chat.history").toEqual(
      expect.arrayContaining(earlierReplies),
    );
    log("native-child-takeover:gateway-history", {
      parentId,
      earlierReplies: earlierReplies.length,
      postRefusalReply: after,
    });
  } finally {
    try {
      await client?.stopAndWait();
    } finally {
      try {
        await instance.cleanup();
      } finally {
        await stopNativeServer?.();
      }
    }
  }
}
