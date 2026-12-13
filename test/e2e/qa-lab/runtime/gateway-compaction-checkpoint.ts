import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { QaBusMessage } from "openclaw/plugin-sdk/qa-channel-protocol";
import type { QaGatewayChild } from "../../../../extensions/qa-lab/api.js";
import {
  CHECKPOINT_LARGE_MODEL_ID as LARGE_MODEL_ID,
  CHECKPOINT_PROOF_SECTIONS as SECTIONS,
  CHECKPOINT_REGENERATION_MARKER,
  CHECKPOINT_SMALL_MODEL_ID as SMALL_MODEL_ID,
  createCheckpointCasePlan,
  startCheckpointProofProvider,
  type CheckpointCasePlan,
  type CheckpointProviderRequest as ProviderRequest,
  type CheckpointSummaryReply,
} from "./gateway-compaction-checkpoint-provider.fixture.js";
import {
  CHECKPOINT_INSTRUCTION_OPENING,
  createCompactionProofCase,
  type CompactionProofCase,
} from "./gateway-compaction-provider.fixture.js";
import {
  adoptCompactionSessionIdentity,
  snapshotCompactionSession,
} from "./gateway-compaction-state.fixture.js";

const SCENARIO_ID = "gateway-compaction-checkpoint";
const SMALL_MODEL_REF = `mock-openai/${SMALL_MODEL_ID}`;
const LARGE_MODEL_REF = `anthropic/${LARGE_MODEL_ID}`;
const SMALL_WINDOW = 200_000;
const TURN_TIMEOUT_MS = 180_000;
/** ~25k estimated tokens per reply: a 200k window crosses its threshold every few turns. */
const GROWTH_FILL_CHARS = 100_000;

async function requireOwnedEnvironment() {
  const tmp = process.env.TMPDIR;
  assert.ok(tmp && path.isAbsolute(tmp), "Outer launcher must own TMPDIR before imports");
  const root = await fs.realpath(tmp);
  for (const name of [
    "HOME",
    "OPENCLAW_HOME",
    "OPENCLAW_STATE_DIR",
    "OPENCLAW_CONFIG_PATH",
    "OPENCLAW_OAUTH_DIR",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
  ]) {
    const value = process.env[name];
    assert.ok(value && path.isAbsolute(value), `Outer launcher must set ${name} before imports`);
    const relative = path.relative(root, value);
    assert.ok(
      relative && !relative.startsWith("..") && !path.isAbsolute(relative),
      `${name} must be inside the owned TMPDIR`,
    );
  }
  assert.equal(process.env.OPENCLAW_HOME, process.env.HOME);
  return root;
}

// Deferred: OpenClaw modules may open state at import, so they load only after the
// isolated child proves it owns every state path.
async function loadRuntime() {
  const [qa, sessions, store, transcript, guards, evidence, writer, hostStore] = await Promise.all([
    import("../../../../extensions/qa-lab/api.js"),
    import("openclaw/plugin-sdk/agent-sessions"),
    import("openclaw/plugin-sdk/session-store-runtime"),
    import("openclaw/plugin-sdk/session-transcript-runtime"),
    import("openclaw/plugin-sdk/string-coerce-runtime"),
    import("./script-evidence.js"),
    import("../../../../src/agents/embedded-agent-runner/run/session-bootstrap.js"),
    import("../../../../src/config/sessions/session-accessor.js"),
  ]);
  return {
    qa,
    sessions,
    store,
    transcript,
    isRecord: guards.isRecord,
    evidence,
    claimAgentSessionWriter: writer.claimAgentSessionWriter,
    loadSessionEntry: hostStore.loadSessionEntry,
    resolveSessionTranscriptDatabasePath: hostStore.resolveSessionTranscriptDatabasePath,
  };
}

type Runtime = Awaited<ReturnType<typeof loadRuntime>>;
type Provider = Awaited<ReturnType<typeof startCheckpointProofProvider>>;
type BusState = ReturnType<Runtime["qa"]["createQaBusState"]>;
type Transport = ReturnType<Runtime["qa"]["createQaChannelTransport"]>;

type SentMessage = { n: number; token: string; text: string };
type Turn = SentMessage & {
  inbound: QaBusMessage;
  replies: QaBusMessage[];
  requests: ProviderRequest[];
};

/** One QA Channel direct conversation: its own per-peer session and provider plan. */
type Conversation = {
  caseId: string;
  sender: string;
  plan: CheckpointCasePlan;
  proof: CompactionProofCase;
  sent: SentMessage[];
};

type Harness = {
  runtime: Runtime;
  gateway: QaGatewayChild;
  state: BusState;
  transport: Transport;
  provider: Provider;
};

function openConversation(harness: Harness, caseId: string): Conversation {
  const plan = createCheckpointCasePlan(caseId);
  harness.provider.arm(plan);
  return {
    caseId,
    sender: `ckpt${caseId}${randomUUID().slice(0, 8)}`,
    plan,
    proof: createCompactionProofCase("success"),
    sent: [],
  };
}

async function resolveSession(harness: Harness, conversation: Conversation) {
  const listed = await harness.gateway.call("sessions.list", { limit: 500 });
  assert.ok(harness.runtime.isRecord(listed) && Array.isArray(listed.sessions));
  const row = listed.sessions
    .filter(harness.runtime.isRecord)
    .find(
      (entry) => typeof entry.key === "string" && entry.key.endsWith(`:${conversation.sender}`),
    );
  assert.ok(row && typeof row.key === "string", "QA Channel turn created no per-peer session");
  assert.ok(row.key.startsWith("agent:qa:"), "QA Channel session left the qa agent");
  conversation.proof.sessionKey = row.key;
  adoptCompactionSessionIdentity(harness.runtime, harness.gateway, conversation.proof);
}

async function sendTurn(harness: Harness, conversation: Conversation, fillChars: number) {
  const n = conversation.sent.length + 1;
  const token = `ckpt-${conversation.caseId}-${n}`;
  // Short enough that the instruction's 100-character index preview carries the token.
  const text = `${token} remember note ${n} exactly`;
  conversation.plan.currentToken = token;
  conversation.plan.fillChars = fillChars;
  const firstRequest = harness.provider.requests.length;
  const inbound = harness.state.addInboundMessage({
    conversation: { id: conversation.sender, kind: "direct" },
    senderId: conversation.sender,
    senderName: conversation.sender,
    text,
  });
  conversation.sent.push({ n, token, text });
  // Rejects a runtime failure reply for this inbound.
  await harness.transport.waitForCompletedReply({
    inbound,
    gateway: harness.gateway,
    timeoutMs: TURN_TIMEOUT_MS,
  });
  const messages = harness.state.getSnapshot().messages;
  const later = messages
    .slice(messages.findIndex((message) => message.id === inbound.id) + 1)
    .filter(
      (message) =>
        message.direction === "outbound" &&
        !message.deleted &&
        message.conversation.id === conversation.sender,
    );
  const replies = later.filter((message) => message.replyToId === inbound.id);
  const turn: Turn = {
    n,
    token,
    text,
    inbound,
    replies,
    requests: harness.provider.requests
      .slice(firstRequest)
      .filter((request) => request.caseId === conversation.caseId),
  };
  assert.deepEqual(
    later.map((message) => message.id),
    replies.map((message) => message.id),
    `Turn ${token} sent an outbound message that is not its reply (an extra prompt)`,
  );
  assert.ok(replies.length > 0, `Turn ${token} delivered no reply`);
  assert.ok(
    replies.every((message) => message.isError !== true),
    `Turn ${token} delivered an error reply`,
  );
  assert.equal(
    replies.filter((message) => message.text.includes(`ACK ${token}`)).length,
    1,
    `Turn ${token} did not deliver the provider's real reply exactly once`,
  );
  if (n === 1) {
    await resolveSession(harness, conversation);
  }
  return turn;
}

const ofKind = (turn: Turn, kind: ProviderRequest["kind"]) =>
  turn.requests.filter((request) => request.kind === kind);

function snapshot(harness: Harness, conversation: Conversation) {
  return snapshotCompactionSession(harness.runtime, harness.gateway, conversation.proof);
}

function assertHeadingsInOrder(text: string, label: string) {
  const lines = text.split("\n");
  let cursor = -1;
  for (const section of SECTIONS) {
    const next = lines.indexOf(`## ${section}`, cursor + 1);
    assert.ok(next > cursor, `${label} omitted or reordered ## ${section}`);
    cursor = next;
  }
}

function assertSummaryRequest(summary: ProviderRequest) {
  assert.ok(summary.instruction?.startsWith(CHECKPOINT_INSTRUCTION_OPENING));
  assertHeadingsInOrder(summary.instruction ?? "", "Summary instruction");
  assert.deepEqual(
    [summary.route, summary.model],
    ["responses", SMALL_MODEL_ID],
    "Summary request left the turn's 200k-window model",
  );
  assert.equal(summary.serverCompaction, false, "Summary request carried server compaction");
}

/** Headings in order, the mock's whole checkpoint, and the exact user texts it indexed. */
function assertCheckpointEntry(
  entry: string,
  summary: ProviderRequest,
  conversation: Conversation,
  label: string,
) {
  assertHeadingsInOrder(entry, `${label} entry`);
  assert.ok(summary.checkpoint && summary.sentinel, `${label}: summary was not answered validly`);
  let position = 0;
  for (const line of summary.checkpoint.split("\n").filter(Boolean)) {
    const found = entry.indexOf(line, position);
    assert.ok(found >= position, `${label}: entry lost or truncated checkpoint line ${line}`);
    position = found + line.length;
  }
  assert.ok(entry.includes(summary.sentinel), `${label}: entry lost its end sentinel`);
  assert.ok(!/…|\[truncated|truncated\]/i.test(entry), `${label}: entry has a truncation marker`);
  const indexed = conversation.sent.filter((message) =>
    (summary.indexLines ?? []).some((line) => line.includes(`${message.token} `)),
  );
  assert.ok(indexed.length > 0, `${label}: summary index carried none of the user's messages`);
  for (const message of indexed) {
    assert.ok(entry.includes(message.text), `${label}: entry lost user text "${message.text}"`);
  }
  return indexed.map((message) => message.n);
}

/** Sends growth turns until one makes a summary request; nothing may commit before it. */
async function growUntilSummary(
  harness: Harness,
  conversation: Conversation,
  committedBefore: number,
  maxTurns: number,
  nextTurn = () => sendTurn(harness, conversation, GROWTH_FILL_CHARS),
) {
  for (let index = 0; index < maxTurns; index += 1) {
    const turn = await nextTurn();
    if (ofKind(turn, "summary").length > 0) {
      return turn;
    }
    assert.equal(ofKind(turn, "agent").length, 1, `Turn ${turn.token} retried its request`);
    assert.equal(
      snapshot(harness, conversation).compactionIds.length,
      committedBefore,
      `Turn ${turn.token} committed a compaction without a summary request`,
    );
  }
  throw new Error(`No threshold crossing within ${maxTurns} turns`);
}

function compactionState(after: ReturnType<typeof snapshot>) {
  return { compactionIds: after.compactionIds, compactionCount: after.compactionCount };
}

async function repeatedCompactions(harness: Harness, evidence: Record<string, unknown>) {
  const conversation = openConversation(harness, "repeat");
  const crossings: { token: string; summary: ProviderRequest }[] = [];
  evidence.crossings = crossings;
  while (crossings.length < 3) {
    const turn = await growUntilSummary(harness, conversation, crossings.length, 20);
    const summaries = ofKind(turn, "summary");
    assert.equal(summaries.length, 1, `Crossing ${crossings.length + 1} needed a retry`);
    const summary = summaries[0]!;
    crossings.push({ token: turn.token, summary });
    const agent = ofKind(turn, "agent");
    assert.equal(agent.length, 1, "The compacted turn did not continue with one request");
    assert.ok(
      agent[0]!.carriedSentinels.includes(summary.sentinel!),
      "The continued request did not carry the new checkpoint",
    );
    assert.equal(snapshot(harness, conversation).compactionIds.length, crossings.length);
  }
  const after = snapshot(harness, conversation);
  evidence.after = compactionState(after);
  evidence.entries = after.compactionSummaries;
  assert.equal(after.compactionIds.length, 3, "Three crossings did not commit three entries");
  assert.equal(after.compactionCount, 3, "Compaction accounting did not count three");
  const indexed: number[][] = [];
  evidence.indexedMessages = indexed;
  for (const [index, { summary }] of crossings.entries()) {
    const label = `compaction ${index + 1}`;
    assertSummaryRequest(summary);
    if (index === 0) {
      assert.equal(summary.previousCheckpoint, undefined, "First request carried a checkpoint");
    } else {
      assert.equal(
        summary.previousCheckpoint,
        crossings[index - 1]!.summary.checkpoint,
        `${label}: instruction did not carry the previous checkpoint verbatim`,
      );
      assert.ok(summary.instruction!.includes("Update it in place"));
    }
    const refs = assertCheckpointEntry(
      after.compactionSummaries[index]!,
      summary,
      conversation,
      label,
    );
    indexed.push(refs);
    assert.ok(refs.includes(1), `${label}: the first user message was not carried`);
  }
}

async function mixedModels(harness: Harness, evidence: Record<string, unknown>) {
  const conversation = openConversation(harness, "mixed");
  const first = await sendTurn(harness, conversation, 1_000);
  assert.equal(ofKind(first, "agent")[0]?.model, SMALL_MODEL_ID);
  let onLarge = false;
  // Alternate models: large-model turns grow history, small-model turns probe its threshold.
  const trigger = await growUntilSummary(harness, conversation, 0, 40, async () => {
    onLarge = !onLarge;
    await harness.gateway.call("sessions.patch", {
      key: conversation.proof.sessionKey,
      model: onLarge ? LARGE_MODEL_REF : SMALL_MODEL_REF,
    });
    const turn = await sendTurn(harness, conversation, onLarge ? 80_000 : 1_000);
    for (const request of ofKind(turn, "agent")) {
      assert.deepEqual(
        [request.route, request.model],
        onLarge ? ["anthropic-messages", LARGE_MODEL_ID] : ["responses", SMALL_MODEL_ID],
        `Turn ${turn.token} reached the wrong model`,
      );
    }
    return turn;
  });
  assert.equal(onLarge, false, "The 1M-window model compacted before the 200k-window model");
  const summaries = ofKind(trigger, "summary");
  evidence.summaries = summaries;
  assert.equal(summaries.length, 1);
  const summary = summaries[0]!;
  assertSummaryRequest(summary);
  const continued = ofKind(trigger, "agent");
  assert.equal(continued.length, 1);
  assert.equal(continued[0]!.serverCompaction, false);
  assert.ok(continued[0]!.carriedSentinels.includes(summary.sentinel!));
  const committed = snapshot(harness, conversation);
  assert.equal(committed.compactionIds.length, 1, "Mixed-model crossing did not commit one entry");
  assert.equal(committed.compactionCount, 1);
  assertCheckpointEntry(committed.compactionSummaries[0]!, summary, conversation, "mixed");
  await harness.gateway.call("sessions.patch", {
    key: conversation.proof.sessionKey,
    model: LARGE_MODEL_REF,
  });
  const next = await sendTurn(harness, conversation, 1_000);
  evidence.next = next.requests;
  assert.equal(ofKind(next, "summary").length, 0);
  const nextAgent = ofKind(next, "agent");
  assert.equal(nextAgent.length, 1);
  assert.deepEqual(
    [nextAgent[0]!.route, nextAgent[0]!.model],
    ["anthropic-messages", LARGE_MODEL_ID],
  );
  assert.ok(nextAgent[0]!.carriedSentinels.includes(summary.sentinel!));
  const after = snapshot(harness, conversation);
  evidence.after = compactionState(after);
  assert.deepEqual(after.compactionIds, committed.compactionIds);
  assert.equal(after.compactionCount, 1);
  assert.equal(
    harness.provider.requests.filter(
      (request) => request.caseId === conversation.caseId && request.kind === "summary",
    ).length,
    1,
    "A large-model turn sent a summary request",
  );
}

async function overflowRecovery(harness: Harness, evidence: Record<string, unknown>) {
  const conversation = openConversation(harness, "overflow");
  // ~75k estimated tokens: compactable history well under the 170k threshold.
  for (let index = 0; index < 5; index += 1) {
    const turn = await sendTurn(harness, conversation, 60_000);
    assert.equal(ofKind(turn, "summary").length, 0, "Setup history crossed the threshold");
  }
  assert.equal(snapshot(harness, conversation).compactionIds.length, 0);
  conversation.plan.overflowNextAgentRequest = true;
  const turn = await sendTurn(harness, conversation, 1_000);
  evidence.requests = turn.requests;
  const agent = ofKind(turn, "agent");
  assert.deepEqual(
    agent.map((request) => request.outcome),
    ["overflow", "reply"],
    "Overflow was not retried exactly once",
  );
  const summaries = ofKind(turn, "summary");
  assert.equal(summaries.length, 1, "Overflow recovery did not run exactly one compaction");
  assertSummaryRequest(summaries[0]!);
  assert.ok(agent[1]!.carriedSentinels.includes(summaries[0]!.sentinel!));
  assert.ok(agent[1]!.bytes < agent[0]!.bytes, "The retried request did not shrink");
  const after = snapshot(harness, conversation);
  evidence.after = compactionState(after);
  assert.equal(after.compactionIds.length, 1);
  assert.equal(after.compactionCount, 1);
  assertCheckpointEntry(after.compactionSummaries[0]!, summaries[0]!, conversation, "overflow");
}

async function failedFirstSummary(
  harness: Harness,
  evidence: Record<string, unknown>,
  caseId: string,
  replies: [CheckpointSummaryReply, CheckpointSummaryReply],
) {
  const conversation = openConversation(harness, caseId);
  conversation.plan.summaryReplies = [...replies];
  const turn = await growUntilSummary(harness, conversation, 0, 20);
  evidence.requests = turn.requests;
  const summaries = ofKind(turn, "summary");
  assert.deepEqual(
    summaries.map((request) => request.outcome),
    replies,
    "Warm failure was not followed by exactly one cold request",
  );
  summaries.forEach(assertSummaryRequest);
  // A regeneration appends the rejection; the cold variant reuses the instruction unchanged.
  assert.equal(summaries[1]!.instruction, summaries[0]!.instruction);
  assert.ok(!summaries[1]!.instruction!.includes(CHECKPOINT_REGENERATION_MARKER));
  const agent = ofKind(turn, "agent");
  assert.equal(agent.length, 1, "The original message was not answered with one request");
  const after = snapshot(harness, conversation);
  evidence.after = compactionState(after);
  if (replies[1] === "valid") {
    assert.equal(after.compactionIds.length, 1, "Cold retry did not commit one entry");
    assert.equal(after.compactionCount, 1);
    assert.ok(agent[0]!.carriedSentinels.includes(summaries[1]!.sentinel!));
    assertCheckpointEntry(after.compactionSummaries[0]!, summaries[1]!, conversation, caseId);
  } else {
    assert.equal(after.compactionIds.length, 0, "Both failures still committed an entry");
    assert.equal(after.compactionCount, 0);
    assert.deepEqual(agent[0]!.carriedSentinels, []);
  }
}

async function runCases(runtime: Runtime, repoRoot: string, artifactBase: string, tmpRoot: string) {
  const state = runtime.qa.createQaBusState();
  const transport = runtime.qa.createQaChannelTransport(state);
  const bus = await runtime.qa.startQaBusServer({ state });
  let provider: Provider | undefined;
  const owner = runtime.qa.createQaGatewayChild();
  const failures: string[] = [];
  let retainedGateway: QaGatewayChild | undefined;
  try {
    provider = await startCheckpointProofProvider(runtime.isRecord);
    const gateway = await owner.start({
      repoRoot,
      command: {
        executablePath: process.execPath,
        argsPrefix: [path.join(repoRoot, "dist", "index.js")],
        tempParentDir: tmpRoot,
      },
      transport,
      transportBaseUrl: bus.baseUrl,
      providerBaseUrl: provider.baseUrl,
      providerMode: "mock-openai",
      primaryModel: SMALL_MODEL_REF,
      alternateModel: LARGE_MODEL_REF,
      forcedRuntime: "openclaw",
      controlUiEnabled: false,
      thinkingDefault: "off",
      mutateConfig: (config) => {
        const providers = config.models?.providers ?? {};
        const small = providers["mock-openai"];
        assert.ok(small, "QA config omitted the mock-openai provider");
        return {
          ...config,
          // Each QA Channel sender owns one session.
          session: { ...config.session, dmScope: "per-peer" },
          cron: { ...config.cron, enabled: false },
          memory: { ...config.memory, search: { ...config.memory?.search, enabled: false } },
          models: {
            ...config.models,
            providers: {
              ...providers,
              "mock-openai": {
                ...small,
                // The config was built for this Gateway alone; adjust its model in place.
                models: small.models.map((model) =>
                  model.id === SMALL_MODEL_ID
                    ? Object.assign(model, { contextWindow: SMALL_WINDOW })
                    : model,
                ),
              },
            },
          },
          agents: {
            ...config.agents,
            defaults: {
              ...config.agents?.defaults,
              // No fallback: every turn runs on the session's selected model.
              model: { primary: SMALL_MODEL_REF },
              // Utility completions (an auto-selected Haiku on Anthropic turns) would add
              // provider traffic outside the turn under test.
              utilityModel: "",
              compaction: { memoryFlush: { enabled: false } },
            },
          },
        };
      },
    });
    retainedGateway = gateway;
    const small = gateway.cfg.models?.providers?.["mock-openai"]?.models.find(
      (model) => model.id === SMALL_MODEL_ID,
    );
    const largeProvider = gateway.cfg.models?.providers?.anthropic;
    const large = largeProvider?.models.find((model) => model.id === LARGE_MODEL_ID);
    assert.deepEqual([small?.api, small?.contextWindow], ["openai-responses", SMALL_WINDOW]);
    assert.equal(large?.api, "anthropic-messages");
    assert.ok((large?.contextWindow ?? 0) >= 1_000_000, "Large model lost its 1M window");
    assert.equal(largeProvider?.baseUrl, provider.baseUrl.replace(/\/v1$/, ""));
    await transport.waitReady({ gateway, timeoutMs: 60_000 });
    const harness: Harness = { runtime, gateway, state, transport, provider };
    const cases: [string, (evidence: Record<string, unknown>) => Promise<void>][] = [
      ["repeated-compactions", (evidence) => repeatedCompactions(harness, evidence)],
      ["mixed-models", (evidence) => mixedModels(harness, evidence)],
      ["overflow-recovery", (evidence) => overflowRecovery(harness, evidence)],
      [
        "warm-empty-cold-valid",
        (evidence) => failedFirstSummary(harness, evidence, "warmempty", ["empty", "valid"]),
      ],
      [
        "warm-length-cold-valid",
        (evidence) => failedFirstSummary(harness, evidence, "warmlength", ["length", "valid"]),
      ],
      [
        "warm-and-cold-fail",
        (evidence) => failedFirstSummary(harness, evidence, "bothfail", ["empty", "length"]),
      ],
    ];
    for (const [name, run] of cases) {
      const evidence: Record<string, unknown> = { case: name };
      try {
        await run(evidence);
        evidence.status = "pass";
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        evidence.status = "fail";
        evidence.error = message;
        failures.push(`${name}: ${message}`);
      } finally {
        await fs.writeFile(
          path.join(artifactBase, `${name}.json`),
          `${JSON.stringify(evidence, null, 2)}\n`,
        );
      }
    }
    await fs.writeFile(
      path.join(artifactBase, "provider-requests.json"),
      `${JSON.stringify(
        provider.requests.map(({ instruction: _instruction, ...request }) => request),
        null,
        2,
      )}\n`,
    );
    await fs.writeFile(
      path.join(artifactBase, "channel-transcript.json"),
      `${JSON.stringify(
        // Snapshot messages are clones; trim the large replies in place.
        state
          .getSnapshot()
          .messages.map((message) => Object.assign(message, { text: message.text.slice(0, 200) })),
        null,
        2,
      )}\n`,
    );
    assert.deepEqual(provider.errors, [], "Checkpoint provider received unexpected traffic");
  } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error));
  } finally {
    const cleanupErrors: unknown[] = [];
    let gatewayStopped = false;
    const cleanup = [
      async () => {
        const stopped = await owner.stop(
          retainedGateway
            ? { keepTemp: true }
            : { preserveToDir: path.join(artifactBase, "gateway-logs") },
        );
        assert.notEqual(stopped.process, "unconfirmed", "Gateway shutdown was not confirmed");
        gatewayStopped = true;
        cleanupErrors.push(...stopped.errors);
      },
      async () => {
        if (!retainedGateway || !gatewayStopped) {
          return;
        }
        const logDir = path.join(artifactBase, "gateway-logs");
        await fs.mkdir(logDir, { recursive: true });
        await fs.writeFile(path.join(logDir, "gateway.log"), retainedGateway.logs());
        const stagedRoot = retainedGateway.runtimeEnv.OPENCLAW_QA_STAGED_RUNTIME_ROOT;
        assert.ok(stagedRoot, "Retained Gateway omitted its owned staging root");
        assert.equal(
          stagedRoot,
          path.join(repoRoot, ".artifacts", "qa-runtime", path.basename(retainedGateway.tempRoot)),
          "Refusing to remove an unrelated staging root",
        );
        await fs.rm(stagedRoot, { recursive: true, force: true });
      },
      async () => {
        await provider?.stop();
      },
      () => bus.stop(),
      async () => {
        if (cleanupErrors.length === 0) {
          await fs.writeFile(path.join(tmpRoot, "gateway-stopped"), "confirmed\n");
        }
      },
    ];
    for (const stop of cleanup) {
      try {
        await stop();
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    if (cleanupErrors.length) {
      failures.push(
        `Gateway proof cleanup failed: ${cleanupErrors.map((error) => (error instanceof Error ? error.message : String(error))).join("; ")}`,
      );
    }
  }
  return failures;
}

export async function runGatewayCompactionCheckpoint(argv: readonly string[]) {
  const tmpRoot = await requireOwnedEnvironment();
  const { values } = parseArgs({
    args: [...argv],
    options: {
      "artifact-base": { type: "string" },
      "repo-root": { type: "string" },
      "isolated-child": { type: "boolean" },
    },
  });
  const repoRoot = path.resolve(
    values["repo-root"] ?? fileURLToPath(new URL("../../../..", import.meta.url)),
  );
  const artifactBase = path.resolve(
    repoRoot,
    values["artifact-base"] ?? `.artifacts/qa-e2e/${SCENARIO_ID}-${randomUUID()}`,
  );
  const artifactRelative = path.relative(repoRoot, artifactBase);
  assert.ok(
    artifactRelative && !artifactRelative.startsWith("..") && !path.isAbsolute(artifactRelative),
    "Artifacts must be inside the repository",
  );
  await fs.access(path.join(repoRoot, "dist", "index.js"));
  await fs.access(path.join(repoRoot, "dist", "plugin-sdk", "qa-lab.js"));
  await fs.mkdir(artifactBase, { recursive: true });
  const runtime = await loadRuntime();
  const writer = runtime.evidence.createQaScriptEvidenceWriter({
    artifactBase,
    logFileName: `${SCENARIO_ID}.log`,
    primaryModel: SMALL_MODEL_REF,
    providerMode: "mock-openai",
    repoRoot,
    target: {
      id: SCENARIO_ID,
      title: "Gateway checkpoint compaction through a real QA Channel conversation",
      sourcePath: `qa/scenarios/runtime/${SCENARIO_ID}.yaml`,
    },
  });
  const startedAt = Date.now();
  let failure: string | undefined;
  try {
    const failures = await runCases(runtime, repoRoot, artifactBase, tmpRoot);
    failure = failures.length ? failures.join("; ") : undefined;
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  }
  const artifacts = (await fs.readdir(artifactBase))
    .filter((name) => name.endsWith(".json"))
    .map((filePath) => ({ filePath, kind: "json" }));
  const status = failure ? "fail" : "pass";
  writer.appendLog(
    `${status}: ${failure ?? "Repeated, mixed-model, overflow and failed-first-summary checkpoint compactions committed the expected SQLite entries and answered every message in its own turn."}\n`,
  );
  await writer.write({ status, durationMs: Date.now() - startedAt, details: failure, artifacts });
  console.log(
    `${SCENARIO_ID}: ${status}; evidence=${path.join(artifactRelative, "qa-evidence.json")}`,
  );
  return failure ? 1 : 0;
}

async function launch(argv: string[]) {
  if (argv.includes("--isolated-child")) {
    return await runGatewayCompactionCheckpoint(argv);
  }
  // The outer process imports only process tooling and owns the child's namespace
  // until verified shutdown, as in gateway-compaction-abort.
  const { runManagedCommand } = await import("../../../../scripts/lib/managed-child-process.mts");
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-checkpoint-proof-")),
  );
  const home = path.join(root, "home");
  const state = path.join(root, "state");
  const config = path.join(root, "openclaw.json");
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    CI: "1",
    HOME: home,
    OPENCLAW_HOME: home,
    OPENCLAW_STATE_DIR: state,
    OPENCLAW_CONFIG_PATH: config,
    OPENCLAW_OAUTH_DIR: path.join(state, "credentials"),
    OPENCLAW_BUILD_PRIVATE_QA: "1",
    TMPDIR: root,
    TMP: root,
    TEMP: root,
    XDG_CONFIG_HOME: path.join(root, "xdg-config"),
    XDG_DATA_HOME: path.join(root, "xdg-data"),
    XDG_CACHE_HOME: path.join(root, "xdg-cache"),
  };
  for (const directory of [
    home,
    state,
    env.OPENCLAW_OAUTH_DIR,
    env.XDG_CONFIG_HOME,
    env.XDG_DATA_HOME,
    env.XDG_CACHE_HOME,
  ]) {
    assert.ok(directory);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  }
  await fs.writeFile(config, "{}\n", { mode: 0o600 });
  let joined = false;
  try {
    const code = await runManagedCommand({
      bin: process.execPath,
      args: ["--import", "tsx", fileURLToPath(import.meta.url), ...argv, "--isolated-child"],
      env,
      requireProcessTreeExit: true,
      timeoutMs: 25 * 60_000,
    });
    joined = true;
    return code;
  } finally {
    const gatewayStopped = await fs
      .readFile(path.join(root, "gateway-stopped"), "utf8")
      .catch(() => "");
    if (joined && gatewayStopped === "confirmed\n") {
      await fs.rm(root, { recursive: true, force: true });
    } else {
      console.error(`Checkpoint proof kept its namespace; shutdown was not confirmed: ${root}`);
    }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  launch(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    });
}
