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
import { assertGatewayAgentsAdmitted } from "../../test/helpers/gateway-agent-admission.js";
import { withCodexNativeThreadReader } from "../../test/helpers/gateway-codex-harness-native-subagent.js";
import {
  createCodexHarnessLiveInstance,
  createCodexHarnessWorkspace as createLiveWorkspace,
  parseCodexHarnessModelKey as parseModelKey,
  extractAssistantTexts,
} from "../../test/helpers/gateway-codex-harness.js";
import { redactSensitiveText } from "../logging/redact.js";
import { runCommandWithTimeout } from "../process/exec.js";
import type { GatewayClient } from "./client.js";
import {
  connectTestGatewayClient,
  ensurePairedTestGatewayClientIdentity,
} from "./gateway-cli-backend.live-helpers.js";

type AuthMode = "api-key" | "codex-auth";
type Command = (params: {
  client: GatewayClient;
  events: EventFrame[];
  sessionKey: string;
  command: string;
  expectedText: string | string[];
}) => Promise<string>;
type Log = (step: string, details?: Record<string, unknown>) => void;
export async function verifyManagedCodexDelegation(params: {
  client: GatewayClient;
  sessionKey: string;
  runParent: (message: string) => Promise<void>;
  timeoutMs: number;
}): Promise<void> {
  const label = `bridge-${randomBytes(4).toString("hex")}`;
  await params.runParent(
    [
      `Use sessions_spawn exactly once with label ${label}, mode run, and cleanup keep.`,
      "Ask the child to choose a fresh UUID and reply with just that UUID.",
      "Wait for the child's result, then reply with just the UUID it returned. Do not generate it yourself.",
    ].join("\n"),
  );
  const child = await params.client.request<SessionsResolveResult>("sessions.resolve", {
    label,
    spawnedBy: params.sessionKey,
  });
  if (!child.ok) {
    throw new Error(`No unique managed child for ${label}`);
  }
  expect(child.key).toContain(":subagent:");
  const replies = async (sessionKey: string) => {
    const history = await params.client.request<{ messages: unknown[] }>("chat.history", {
      sessionKey,
      limit: 30,
    });
    return extractAssistantTexts(history.messages).map((text) => text.trim());
  };
  await expect
    .poll(
      async () => {
        const [childReplies, parentReplies] = await Promise.all([
          replies(child.key),
          replies(params.sessionKey),
        ]);
        return childReplies.some(
          (text) =>
            /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu.test(text) &&
            parentReplies.includes(text),
        );
      },
      { timeout: params.timeoutMs, interval: 1_000 },
    )
    .toBe(true);
}

async function seedNativeChildResults(params: {
  instance: Awaited<ReturnType<typeof createCodexHarnessLiveInstance>>;
  modelKey: string;
  parentId: string;
  authMode: AuthMode;
  thinking: string;
  timeoutMs: number;
}) {
  const { instance, modelKey } = params;
  const codexPackage = bundledPluginFileAt(
    path.resolve(import.meta.dirname, "../.."),
    "codex",
    "package.json",
  );
  const codex = createRequire(codexPackage).resolve("@openai/codex/bin/codex.js");
  const cwd = instance.state.workspaceDir;
  const codexHome = path.join(instance.state.agentDir("dev"), "codex-home");
  await fs.mkdir(codexHome, { recursive: true, mode: 0o700 });
  if (params.authMode === "codex-auth") {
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
    timeoutMs: params.timeoutMs,
    killProcessTree: true,
  };
  if (params.authMode === "api-key") {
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
  const token = randomBytes(4).toString("hex");
  const results = [`FIRST-${token}`, `SECOND-${token}`];
  // Seed an existing V2 family natively. Gateway turns must keep their managed delegation policy.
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
      "-c",
      `model_reasoning_effort=${JSON.stringify(params.thinking)}`,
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
    codex,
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
    // No thread ID is supplied: only the retained parent binding can route this native turn.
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

export async function runNativeChildTakeoverProbe({
  modelKey,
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
    nativeControlCommand?: string;
  }) => Promise<void>;
}) {
  const token = `test-${randomUUID()}`;
  const instance = await createCodexHarnessLiveInstance(token, authMode);
  let client: GatewayClient | undefined;
  const events: EventFrame[] = [];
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
    await configure(config);
    const deviceIdentity = await ensurePairedTestGatewayClientIdentity({
      displayName: "vitest-native-child-takeover",
    });
    const connect = async () => {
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
    const runId = randomUUID();
    const result = await client.request(
      "agent",
      { sessionKey, idempotencyKey: runId, message: "Reply exactly PARENT-READY." },
      { expectFinal: true, timeoutMs },
    );
    expect(result.status).toBe("ok");
    const ready = events
      .filter((event) => event.event === "agent")
      .map((event) => asOptionalRecord(event.payload))
      .find(
        (event) =>
          event?.runId === runId &&
          event.stream === "codex_app_server.lifecycle" &&
          asOptionalRecord(event.data)?.phase === "thread_ready",
      );
    const parentId = asOptionalRecord(ready?.data)?.threadId;
    if (typeof parentId !== "string") {
      throw new Error("No native Gateway parent was observed");
    }
    await client.stopAndWait();
    await instance.stopGateway();
    const seed = await seedNativeChildResults({
      instance,
      modelKey,
      parentId,
      authMode,
      timeoutMs,
      thinking,
    });
    await configure({ ...config, nativeControlCommand: seed.codex });
    client = await connect();
    await command({
      client,
      events,
      sessionKey,
      command: `/model ${modelKey} --runtime codex`,
      expectedText: "Runtime set to codex",
    });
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
  } finally {
    try {
      await client?.stopAndWait();
    } finally {
      await instance.cleanup();
    }
  }
}
