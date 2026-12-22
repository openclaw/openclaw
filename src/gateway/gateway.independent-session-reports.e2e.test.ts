import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { assert, expect, it, vi } from "vitest";
import { createSolidPngBuffer } from "../../test/helpers/image-fixtures.js";
import { resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import { enqueueSessionEventForHost } from "../auto-reply/reply/session-event-handoff.js";
import { loadSessionEntry, updateSessionEntry } from "../config/sessions/session-accessor.js";
import { withPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import {
  captureSessionEventTarget,
  createSessionEventEnqueuer,
} from "../plugins/runtime/runtime-session-events.js";
import { isIncognitoSessionKey } from "../routing/session-key.js";
import { readSessionTranscriptRunId } from "../sessions/transcript-events.js";
import { recordAgentProvenance } from "../state/agent-provenance.js";
import { readAgentDeletionJournal } from "../test-utils/agent-deletion-journal.js";
import {
  enableProofSessionOrchestrator,
  expectProofIdle,
  gateway,
  gatewayContext,
  observeProofSteeringAdmission,
  proofSend,
  registerProofModelScript,
  startProofTurn as start,
  visibleAnswers,
  waitForProofRun,
} from "./gateway.sessions-send-provenance.test-support.js";

enableProofSessionOrchestrator("research");

it("keeps the agent named by the worker-messages startup option", async () => {
  await expect(
    gateway.client.request("agents.delete", { agentId: "research", deleteFiles: true }),
  ).rejects.toThrow(
    'Agent "research" is required by --dangerously-allow-worker-messages-as-user and cannot be deleted. Restart the Gateway without that option, then retry.',
  );
  expect(readAgentDeletionJournal("research")).toBeUndefined();
  await expect(gateway.client.request("agents.list", {})).resolves.toMatchObject({
    agents: expect.arrayContaining([expect.objectContaining({ id: "research" })]),
  });
  expect(gatewayContext.isSessionOrchestrator?.("research")).toBe(true);
});

it("keeps only contained creation available after steering", async ({ signal }) => {
  const marker = "PROVENANCE_SOURCE_steered_creation";
  const sessionKey = "agent:research:dashboard:steered-creation";
  const guidance = `${marker}_guidance`;
  using steering = await observeProofSteeringAdmission(guidance);
  const outputs: unknown[] = [];
  registerProofModelScript(marker, async ({ prompt, tools, result, output }) => {
    if (!tools.length) {
      return { text: "Session" };
    }
    if (!prompt.includes(guidance)) {
      await gateway.client.request("chat.send", {
        sessionKey,
        message: guidance,
        queueMode: "steer",
        idempotencyKey: randomUUID(),
      });
      await steering.waitForAdmission(run, signal);
      return { text: "Received" };
    }
    if (output !== undefined) {
      outputs.push(result ?? output);
    }
    if (outputs.length === 0) {
      return { tool: { name: "sessions_create", args: {} } };
    }
    if (outputs.length === 1) {
      return { tool: { name: "sessions_create", args: { asUser: true } } };
    }
    return { text: "Done" };
  });
  const run = start(sessionKey, marker);
  await run;
  const [ordinary, required] = outputs;
  assert(isRecord(ordinary) && typeof ordinary.sessionKey === "string", JSON.stringify(ordinary));
  const child = loadSessionEntry({ agentId: "research", sessionKey: ordinary.sessionKey });
  expect(child).toMatchObject({ createdVia: "spawn", creatorSession: { sessionKey } });
  expect(child?.parentSessionKey).toBeUndefined();
  expect(JSON.stringify(required)).toContain(
    "Ask for a child session using normal delegation rules",
  );
}, 60_000);

it.each([
  [true, "before"],
  [false, "before"],
  [true, "after"],
  [false, "after"],
] as const)(
  "keeps the saved chat on Stop (asUser=%s, %s input acceptance)",
  async (asUser, when) => {
    const marker = `PROVENANCE_SOURCE_stop_${asUser}_${when}`;
    const sessionKey = `agent:research:dashboard:stop-${asUser}-${when}`;
    const agentId = asUser ? "main" : "research";
    const brief = `${marker}_BRIEF`;
    const reply = `${marker}_REPLY`;
    const stop = Promise.withResolvers<void>();
    registerProofModelScript(marker, async ({ prompt, tools, output }) => {
      if (!tools.length || output !== undefined) {
        return { text: "Done" };
      }
      if (prompt.includes(brief)) {
        await stop.promise;
        return { text: reply };
      }
      return { tool: { name: "sessions_create", args: { asUser, agentId, message: brief } } };
    });
    await gateway.client.request("sessions.create", { key: sessionKey, agentId: "research" });
    const tools = await import("../agents/tools/in-process-gateway.js");
    using request = vi.spyOn(tools, "callInProcessGatewayToolWithCreation");
    const writer = await import("./session-create-service.js");
    const create = writer.createGatewaySession;
    let stopped: unknown;
    using creation = vi.spyOn(writer, "createGatewaySession").mockImplementationOnce((params) =>
      create({
        ...params,
        afterCreate: async (session) => {
          try {
            if (when === "after") {
              await params.afterCreate?.(session);
            }
            stopped = await gateway.client.request("chat.abort", { sessionKey });
          } finally {
            stop.resolve();
          }
          if (when === "before") {
            await params.afterCreate?.(session);
          }
        },
      }),
    );
    const { runId } = await gateway.client.request<{ runId: string }>("chat.send", {
      sessionKey,
      message: marker,
      idempotencyKey: randomUUID(),
    });
    await waitForProofRun(runId);
    expect(creation).toHaveBeenCalledOnce();
    const result = request.mock.results[0];
    assert(result?.type === "return");
    const saved = await result.value;
    expect(stopped).toMatchObject({ aborted: true });
    assert(isRecord(saved) && typeof saved.key === "string");
    expect(loadSessionEntry({ agentId, sessionKey: saved.key })).toMatchObject({
      sessionId: saved.sessionId,
      createdVia: asUser ? "operator" : "spawn",
    });
    expect(saved.runStarted, JSON.stringify(saved.runError)).toBe(when === "after");
    if (when === "after") {
      expect(await waitForProofRun(saved.runId)).toMatchObject({ status: "ok" });
    } else {
      expect(saved.runError).toMatchObject({ message: expect.stringContaining("aborted") });
    }
    await expectProofIdle();
    const history = await gateway.client.request<{ messages: unknown[] }>("chat.history", {
      sessionKey: saved.key,
    });
    expect(
      history.messages.filter((message) => JSON.stringify(message).includes(reply)),
    ).toHaveLength(when === "after" ? 1 : 0);
  },
  60_000,
);

it.each(["opening", "followup"])(
  "keeps the %s worker image when permissions change after preparation",
  async (kind) => {
    const marker = `PROVENANCE_SOURCE_worker_media_${kind}`;
    const coordinator = `agent:research:dashboard:worker-media-${kind}`;
    const dir = resolveAgentWorkspaceDir(gatewayContext.getRuntimeConfig(), "main");
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, "worker.png");
    await writeFile(file, createSolidPngBuffer(1, 1, { r: 0, g: 64, b: 128 }));
    await gateway.client.request("sessions.create", {
      key: coordinator,
      agentId: "research",
      permissionMode: "guarded",
    });
    let preparedMode: string | undefined;
    let worker: string | undefined;
    registerProofModelScript(marker, async ({ prompt, tools, result }) => {
      if (!tools.length) {
        return { text: "Chart" };
      }
      if (prompt.includes(`${marker}_DRAW`)) {
        return { text: `MEDIA:${file}` };
      }
      if (!worker) {
        if (typeof result?.sessionKey !== "string") {
          return {
            tool: {
              name: "sessions_create",
              args: {
                agentId: "main",
                ...(kind === "opening" ? { message: `${marker}_DRAW` } : {}),
              },
            },
          };
        }
        worker = result.sessionKey;
        if (kind === "opening") {
          return { text: "Sent" };
        }
        await updateSessionEntry({ agentId: "main", sessionKey: worker }, () => ({
          permissionMode: "full",
        }));
        return proofSend(worker, `${marker}_DRAW`, "followup");
      }
      return { text: "Sent" };
    });
    const media = await import("./server-methods/chat-reply-media.js");
    const prepare = media.prepareWebchatReplyMediaForDisplay;
    using preparation = vi.spyOn(media, "prepareWebchatReplyMediaForDisplay");
    preparation.mockImplementation(async (params) => {
      const result = await prepare(params);
      const { agentId, sessionKey } = params.scope;
      if (sessionKey && agentId === "main") {
        preparedMode ??= params.scope.sessionEntry?.permissionMode;
        await updateSessionEntry({ agentId, sessionKey }, () => ({ permissionMode: "guarded" }));
      }
      return result;
    });
    await start(coordinator, `${marker}_START`);
    expect(preparedMode).toBe(kind === "opening" ? "read-only" : "guarded");
    assert(worker);
    expect(loadSessionEntry({ agentId: "main", sessionKey: worker })?.permissionMode).toBe(
      "guarded",
    );
    const answers = await visibleAnswers(worker);
    expect(answers.filter((text) => text.includes("/api/chat/media/outgoing/"))).toHaveLength(1);
  },
);

it("limits owner attribution to direct assignments and reviews of the same worker", async ({
  signal,
}) => {
  const marker = "PROVENANCE_SOURCE_orchestrator";
  const orchestrator = "agent:research:dashboard:orchestrator";
  const restricted = "agent:deployment:dashboard:restricted";
  const issued = new Set<string>();
  const results = new Map<string, Record<string, unknown> | undefined>();
  const tools = new Map<string, string[]>();
  const prompts = new Map<string, string>();
  let reviewStep = 0;
  const guidance = `${marker}_GUIDANCE`;
  registerProofModelScript(
    marker,
    async ({ prompt, modelInput, result, output, tools: available, sessionCreateParameters }) => {
      if (!available.length) {
        return { text: "Worker session" };
      }
      const step = prompt.split(`${marker}_`)[1]?.split(/\W/)[0] ?? "";
      tools.set(step, available);
      prompts.set(step, modelInput);
      if (step === "CREATE" || step === "PEER") {
        expect(sessionCreateParameters).toHaveProperty("properties.asUser");
      } else if (step === "RESTRICTED") {
        expect(sessionCreateParameters).not.toHaveProperty("properties.asUser");
      }
      if (step === "OPEN" || step === "MANUAL") {
        return { text: "Worker started" };
      }
      if (step === "CORRECT") {
        const message = `${marker}_CHANGE`;
        using correction = await observeProofSteeringAdmission(message);
        await gateway.client.request("chat.send", {
          sessionKey: orchestrator,
          message,
          queueMode: "steer",
          idempotencyKey: randomUUID(),
        });
        await correction.waitForAdmission(correct, signal);
        return { text: "Received" };
      }
      if (step === "BUSY") {
        await gateway.client.request("chat.send", {
          sessionKey: orchestrator,
          message: `${marker}_STEER`,
          idempotencyKey: randomUUID(),
        });
        await steering.waitForAdmission(busy, signal);
        return { text: "Started" };
      }
      if (step === "BRIEF") {
        return { text: "NO_REPLY" };
      }
      if (
        [
          "CHECK",
          "CORRECTED",
          "UNRELATED",
          "GUIDANCE",
          "REVISION",
          "ORDINARY",
          "OTHERWORKER",
          "STALE",
          "AMEND",
        ].includes(step)
      ) {
        return { text: "Worker ready" };
      }
      if (step === "REVIEW" || step === "CREATEREVIEW") {
        const opening = step === "CREATEREVIEW";
        const actions = opening ? ["AMEND"] : ["ORDINARY", "OTHERWORKER", "REVISION", "STALE"];
        const action = actions[reviewStep++];
        if (!action) {
          return { text: "Done" };
        }
        return {
          tool: {
            name: "sessions_send",
            args: {
              sessionKey: results.get(action === "OTHERWORKER" ? "EMPTY" : "CREATE")?.sessionKey,
              mode: "followup",
              message: `${marker}_${action}`,
              ...(action !== "ORDINARY" && {
                revisionOf: results.get(opening ? "CREATE" : "SEND")?.runId,
              }),
            },
          },
        };
      }
      if (issued.has(step)) {
        results.set(step, result ?? { error: output });
        return { text: "Done" };
      }
      issued.add(step);
      if (step === "CHANGE") {
        return proofSend(results.get("CREATE")?.sessionKey, `${marker}_CORRECTED`, "followup");
      }
      if (step === "EMPTY") {
        return { tool: { name: "sessions_create", args: {} } };
      }
      if (step === "STEER") {
        return {
          tool: {
            name: "sessions_send",
            args: {
              sessionKey: results.get("CREATE")?.sessionKey,
              message: guidance,
              timeoutSeconds: 0,
            },
          },
        };
      }
      if (step === "ASSIGN" || step === "OTHER") {
        const own = step === "ASSIGN";
        return proofSend(
          own ? results.get("EMPTY")?.sessionKey : manual.key,
          `${marker}_${own ? "BRIEF" : "UNRELATED"}`,
          "followup",
        );
      }
      if (step === "REPLAY") {
        return { text: "Done" };
      }
      if (step === "SEND" || step === "RELAY") {
        const sessionKey = step === "SEND" ? results.get("CREATE")?.sessionKey : orchestrator;
        const message = step === "SEND" ? `${marker}_CHECK` : `${marker}_PEER`;
        return {
          tool: { name: "sessions_send", args: { sessionKey, message, timeoutSeconds: 30 } },
        };
      }
      return {
        tool: {
          name: "sessions_create",
          args: {
            ...(step === "CREATE" ? {} : { asUser: true }),
            agentId: step === "RESTRICTED" ? "research" : "main",
            message: `${marker}_OPEN`,
          },
        },
      };
    },
  );
  await gateway.client.request("sessions.create", {
    key: orchestrator,
    agentId: "research",
    permissionMode: "guarded",
  });
  await gateway.client.request("sessions.create", { key: restricted, agentId: "deployment" });
  const manual = await gateway.client.request<{ key: string; runId: string }>("sessions.create", {
    agentId: "main",
    message: `${marker}_MANUAL`,
  });
  expect(await waitForProofRun(manual.runId)).toMatchObject({ status: "ok" });
  const direct = loadSessionEntry({ sessionKey: manual.key, agentId: "main" });
  expect(direct?.permissionMode).toBe("read-only");
  expect(tools.get("MANUAL")).toContain("read");
  expect(tools.get("MANUAL")).not.toContain("write");
  await start(orchestrator, `${marker}_CREATE`);
  const created = results.get("CREATE");
  expect(created).toMatchObject({ runStarted: true, runId: expect.any(String) });
  const sessionKey = created?.sessionKey;
  if (typeof sessionKey !== "string") {
    throw new Error(`Missing worker: ${JSON.stringify(created)}`);
  }
  expect(await waitForProofRun(created?.runId)).toMatchObject({ status: "ok" });
  const worker = loadSessionEntry({ sessionKey, agentId: "main" });
  const owner = loadSessionEntry({ sessionKey: orchestrator, agentId: "research" })?.createdActor;
  expect(owner).toMatchObject({ type: "human", source: "profile", id: expect.any(String) });
  expect(worker).toMatchObject({ createdVia: "operator", createdActor: owner, spawnDepth: 0 });
  expect(worker?.createdActor?.delegatedBy).toBeDefined();
  expect(worker?.spawnedBy).toBeUndefined();
  expect(worker?.parentSessionKey).toBeUndefined();
  expect(tools.get("CREATE")).not.toContain("message");
  expect(tools.get("OPEN")).toContain("message");
  expect({ mode: worker?.permissionMode, tools: tools.get("OPEN")?.toSorted() }).toEqual({
    mode: direct?.permissionMode,
    tools: tools.get("MANUAL")?.toSorted(),
  });
  await start(orchestrator, `${marker}_EMPTY`);
  await start(orchestrator, `${marker}_SEND`);
  expect(results.get("SEND")).toMatchObject({ status: "ok", sessionKey, reply: "Worker ready" });
  const resultId = results.get("SEND")?.runId;
  assert(typeof created?.runId === "string");
  const openingId = created.runId;
  assert(typeof resultId === "string");
  await withPluginRuntimeGatewayRequestScope(
    {
      pluginId: "provenance-sink",
      resolveGatewayContext: gatewayContext.resolveGatewayContext,
      isWebchatConnect: () => false,
    },
    async () => {
      const enqueue = createSessionEventEnqueuer(enqueueSessionEventForHost);
      for (const step of ["CREATEREVIEW", "REVIEW", "REPLAY"]) {
        reviewStep = 0;
        const receipt = enqueue(`${marker}_${step}`, {
          agentId: "research",
          sessionKey: orchestrator,
          expectedTarget: await captureSessionEventTarget("research", orchestrator),
          presentation: "internal",
          idempotencyKey: step,
          workerRevisionAsUser: step === "CREATEREVIEW" ? openingId : resultId,
        });
        expect(await receipt.settled).toMatchObject({ status: "completed" });
        await expectProofIdle();
      }
    },
  );
  for (const step of ["ORDINARY", "OTHERWORKER", "STALE"]) {
    expect(prompts.get(step), step).toContain("[Inter-session message]");
  }
  expect(prompts.get("CREATEREVIEW")).toContain(`revisionOf="${openingId}"`);
  expect(prompts.get("REVIEW")).toContain(`revisionOf="${resultId}"`);
  expect(prompts.get("REPLAY")).not.toContain("revisionOf=");
  await start(restricted, `${marker}_RESTRICTED`);
  await start(restricted, `${marker}_RELAY`);
  const correct = start(orchestrator, `${marker}_CORRECT`);
  await correct;
  expect(results.get("CHANGE")).toMatchObject({
    sessionKey,
    status: "accepted",
    targetDisposition: "queued",
  });
  using steering = await observeProofSteeringAdmission(guidance);
  const busy = start(sessionKey, `${marker}_BUSY`);
  await busy;
  expect(results.get("STEER")).toMatchObject({ status: "accepted", targetDisposition: "steered" });
  expect(tools.get("GUIDANCE")?.toSorted()).toEqual(tools.get("BUSY")?.toSorted());
  await start(orchestrator, `${marker}_ASSIGN`);
  expect(results.get("ASSIGN")).toMatchObject({
    status: "accepted",
    sessionKey: results.get("EMPTY")?.sessionKey,
    delivery: { status: "skipped" },
  });
  await start(orchestrator, `${marker}_OTHER`);
  expect(prompts.get("UNRELATED")).toContain("[Inter-session message]");
  expect(results.get("EMPTY")?.sessionKey).toMatch(/^agent:research:dashboard:/);
  for (const step of ["OPEN", "CHECK", "CORRECTED", "BRIEF", "GUIDANCE", "REVISION", "AMEND"]) {
    expect.soft(prompts.get(step), step).toContain(`${marker}_${step}`);
    expect.soft(prompts.get(step), step).not.toContain("[Owner-delegated request]");
    expect.soft(prompts.get(step), step).not.toContain("Handle this request on behalf of");
    expect.soft(prompts.get(step), step).not.toContain("[Inter-session message]");
  }
  expect(prompts.get("BRIEF")).toContain("tools are limited to what Guarded allows");
  expect(prompts.get("BRIEF")).not.toContain(orchestrator);
  expect(prompts.get("PEER")).toContain("[Inter-session message]");
  const history = await gateway.client.request<{ messages: unknown[] }>("chat.history", {
    sessionKey,
  });
  for (const step of ["OPEN", "CHECK", "CORRECTED", "GUIDANCE", "REVISION", "AMEND"]) {
    const entry = history.messages.find(
      (message) =>
        isRecord(message) &&
        message.role === "user" &&
        JSON.stringify(message.content)?.includes(`${marker}_${step}`),
    );
    assert(isRecord(entry));
    expect(entry.provenance, step).toEqual(
      step === "OPEN"
        ? { kind: "external_user" }
        : { kind: "external_user", sourceTool: "sessions_send" },
    );
    expect(entry["__openclaw"]).toMatchObject({
      senderIdentity: { type: "profile", id: owner?.id },
    });
    expect(entry.senderLabel).toBeUndefined();
  }
  await recordAgentProvenance("research", { createdVia: "agent", creatorAgentId: "deployment" });
  await start(orchestrator, `${marker}_REPLACED`);
  for (const step of ["RESTRICTED", "PEER", "REPLACED"]) {
    const refusal = results.get(step);
    expect(refusal, step).toMatchObject({
      error: expect.stringContaining("Ask for a child session using normal delegation rules"),
    });
    expect(refusal).not.toHaveProperty("sessionKey");
  }
}, 60_000);

it("shows independent session reports while keeping supervised coordination private", async () => {
  for (const independent of [false, true]) {
    const marker = `PROVENANCE_SOURCE_report_visibility_${independent}`;
    const parentKey = `agent:main:dashboard:report-visibility-${independent}`;
    const report = `${marker}_UPDATE`;
    const reply = `${marker}_REPLY`;
    let childKey: string | undefined;
    let created = false;
    let sent = false;
    let reportRunId: unknown;
    const requests: unknown[] = [];
    registerProofModelScript(marker, (request) => {
      if (request.tools.length === 0) {
        return { text: "Report visibility" };
      }
      requests.push(request);
      const { prompt, result } = request;
      if (prompt.includes(`${marker}_SEND`)) {
        if (!sent) {
          sent = true;
          return {
            tool: {
              name: "sessions_send",
              args: {
                sessionKey: parentKey,
                message: report,
                timeoutSeconds: 0,
              },
            },
          };
        }
        expect(result).toMatchObject({ status: "accepted" });
        reportRunId = result?.runId;
        return { text: `${marker}_SENT` };
      }
      if (prompt.includes(report)) {
        return { text: reply };
      }
      if (prompt.includes(`${marker}_IDLE`)) {
        return { text: `${marker}_READY` };
      }
      if (!created) {
        created = true;
        return {
          tool: {
            name: independent ? "sessions_create" : "sessions_spawn",
            args: independent
              ? { label: marker }
              : {
                  task: `${marker}_IDLE`,
                  visible: true,
                  label: marker,
                },
          },
        };
      }
      const key = independent ? result?.sessionKey : result?.childSessionKey;
      if (!childKey && typeof key === "string") {
        childKey = key;
      }
      return { text: `${marker}_CREATED` };
    });
    await gateway.client.request("sessions.create", { key: parentKey, agentId: "main" });
    await start(parentKey, `${marker}_CREATE`);
    expect(childKey, JSON.stringify(requests)).toBeDefined();
    if (!childKey) {
      throw new Error("creation did not return a session key");
    }
    const entry = loadSessionEntry({ agentId: "main", sessionKey: childKey });
    if (independent) {
      await gateway.client.request("sessions.reset", { key: childKey });
      const reset = loadSessionEntry({ agentId: "main", sessionKey: childKey });
      expect(reset).toMatchObject({
        createdIndependently: true,
        creatorSession: { sessionKey: parentKey },
        spawnDepth: 0,
      });
      expect(reset?.spawnedBy).toBeUndefined();
    } else {
      expect(entry).toMatchObject({ spawnedBy: parentKey, spawnDepth: 1 });
    }
    await start(childKey, `${marker}_SEND`);
    expect(typeof reportRunId).toBe("string");
    const history = await gateway.client.request<{ messages: unknown[] }>("chat.history", {
      sessionKey: parentKey,
      limit: 100,
    });
    const messages = history.messages.filter(isRecord);
    const incoming = messages.find(
      (message) =>
        isRecord(message.provenance) &&
        message.provenance.sourceTool === "sessions_send" &&
        JSON.stringify(message.content).includes(report),
    );
    const response = messages.find(
      (message) =>
        message.role === "assistant" &&
        readSessionTranscriptRunId(message) === reportRunId &&
        JSON.stringify(message.content).includes(reply),
    );
    if (independent) {
      expect(incoming).toMatchObject({
        role: "assistant",
        provenance: {
          kind: "inter_session",
          sourceSessionKey: childKey,
          sourceTool: "sessions_send",
        },
      });
      expect(incoming?.display).not.toBe(false);
      expect(response).toBeDefined();
      expect(response?.display).not.toBe(false);
    } else {
      expect(incoming).toBeUndefined();
      expect(response).toBeUndefined();
    }
  }
}, 60_000);

it("keeps an independent opening's result obligation while accepting its peer silence", async () => {
  const marker = "PROVENANCE_SOURCE_independent_obligation";
  const parentKey = "agent:main:dashboard:independent-obligation";
  const opening = `${marker}_OPENING`;
  const note = `${marker}_NOTE`;
  const openingPrompts: string[] = [];
  const notePrompts: string[] = [];
  let created: Record<string, unknown> | undefined;
  let sendIssued = false;
  let sent: Record<string, unknown> | undefined;
  registerProofModelScript(marker, (request) => {
    if (request.tools.length === 0) {
      return { text: "Independent obligation" };
    }
    const { prompt, result } = request;
    if (prompt.includes(note)) {
      notePrompts.push(prompt);
      return { text: "NO_REPLY" };
    }
    if (prompt.includes(opening)) {
      openingPrompts.push(prompt);
      return { text: openingPrompts.length === 1 ? "NO_REPLY" : `${marker}_OPENING_RESULT` };
    }
    if (prompt.includes(`${marker}_CREATE`)) {
      if (!result) {
        return {
          tool: { name: "sessions_create", args: { label: marker, message: opening } },
        };
      }
      created = result;
      return { text: `${marker}_CREATED` };
    }
    if (prompt.includes(`${marker}_SEND`)) {
      if (!sendIssued) {
        sendIssued = true;
        return {
          tool: {
            name: "sessions_send",
            args: { sessionKey: created?.sessionKey, message: note, timeoutSeconds: 30 },
          },
        };
      }
      sent = result;
      return { text: `${marker}_SENT` };
    }
    throw new Error(`Unexpected independent obligation prompt ${prompt.slice(0, 300)}`);
  });
  await gateway.client.request("sessions.create", { key: parentKey, agentId: "main" });
  await start(parentKey, `${marker}_CREATE`);
  expect(created).toMatchObject({ runStarted: true });
  const childKey = created?.sessionKey;
  if (typeof childKey !== "string" || typeof created?.runId !== "string") {
    throw new Error(`sessions_create did not start a run: ${JSON.stringify(created)}`);
  }
  const openingOutcome = await waitForProofRun(created?.runId);
  await expectProofIdle();
  expect(loadSessionEntry({ agentId: "main", sessionKey: childKey })).toMatchObject({
    createdIndependently: true,
    creatorSession: { sessionKey: parentKey, spawnDepth: 1 },
    spawnDepth: 0,
  });

  await start(parentKey, `${marker}_SEND`);
  expect({
    opening: { status: openingOutcome.status, modelCalls: openingPrompts.length },
    note: { result: sent, modelCalls: notePrompts.length },
  }).toMatchObject({
    opening: { status: "ok", modelCalls: 2 },
    note: { result: { status: "no_reply", sessionKey: childKey }, modelCalls: 1 },
  });
}, 60_000);

it("creates an independent session as a root that keeps its creator's limits", async () => {
  const marker = "PROVENANCE_SOURCE_independent_root";
  const creatorKey = "agent:main:dashboard:independent-root";
  const opening = `${marker}_OPENING`;
  const nested = `${marker}_NESTED`;
  const prompts: string[] = [];
  const calls = [
    { name: "sessions_create", args: { label: `${marker}_started`, message: opening } },
    { name: "sessions_create", args: { label: `${marker}_idle` } },
    {
      name: "sessions_spawn",
      args: { visible: true, label: `${marker}_child`, task: `${marker}_CHILD` },
    },
  ];
  const results: Array<Record<string, unknown> | undefined> = [];
  let step = 0;
  let nestedResult: Record<string, unknown> | undefined;
  registerProofModelScript(marker, ({ prompt, modelInput, tools, result }) => {
    if (!tools.length) {
      return { text: "Session" };
    }
    if (prompt.includes(nested)) {
      nestedResult = result;
      return result
        ? { text: "Done" }
        : { tool: { name: "sessions_create", args: { label: nested } } };
    }
    if (prompt.includes(`${marker}_CHILD`)) {
      return { text: "ok" };
    }
    if (prompt.includes(opening)) {
      prompts.push(modelInput);
      return { text: "ok" };
    }
    if (step > 0) {
      results.push(result);
    }
    const tool = calls[step++];
    return tool ? { tool } : { text: "Done" };
  });
  await gateway.client.request("sessions.create", {
    key: creatorKey,
    agentId: "main",
    permissionMode: "guarded",
    communication: { receive: "never" },
  });
  await start(creatorKey, `${marker}_CREATE`);
  await expectProofIdle();
  const keys = [results[0]?.sessionKey, results[1]?.sessionKey, results[2]?.childSessionKey];
  const [startedKey, idleKey, childKey] = keys;
  assert(typeof startedKey === "string" && typeof idleKey === "string", JSON.stringify(results));
  assert(typeof childKey === "string", JSON.stringify(results));

  const listed = await gateway.client.request<{ sessions: Record<string, unknown>[] }>(
    "sessions.list",
    { limit: 200 },
  );
  const row = (key: string) => listed.sessions.find((session) => session.key === key);
  for (const key of [startedKey, idleKey]) {
    const entry = loadSessionEntry({ agentId: "main", sessionKey: key });
    expect(entry).toMatchObject({
      creatorSession: { sessionKey: creatorKey, spawnDepth: 1 },
      spawnDepth: 0,
      permissionMode: "guarded",
      communication: { receive: "never" },
      chatType: "direct",
    });
    for (const field of ["spawnedBy", "parentSessionKey", "completionOwnerSessionKey"]) {
      expect(entry, field).not.toHaveProperty(field, expect.anything());
    }
    for (const field of ["spawnedBy", "parentSessionKey", "controlOwnerSessionKey"]) {
      expect(row(key)?.[field], field).toBeUndefined();
    }
  }
  expect(row(childKey)).toMatchObject({ parentSessionKey: creatorKey, spawnDepth: 1 });
  expect(row(creatorKey)?.childSessions).toEqual([childKey]);

  expect(prompts[0]).toContain(`sourceSession=${creatorKey}`);
  expect(prompts[0]).toContain("sourceTool=sessions_create isUser=false");
  expect(prompts[0]).toContain("This session is independent");
  expect(prompts[0]).not.toContain("[Spawning-parent assignment]");
  const history = await gateway.client.request<{ messages: unknown[] }>("chat.history", {
    sessionKey: startedKey,
  });
  expect(history.messages[0]).toMatchObject({
    role: "user",
    provenance: {
      kind: "inter_session",
      sourceSessionKey: creatorKey,
      sourceTool: "sessions_create",
    },
  });

  await start(startedKey, nested);
  assert(typeof nestedResult?.sessionKey === "string", JSON.stringify(nestedResult));
  expect(loadSessionEntry({ agentId: "main", sessionKey: nestedResult.sessionKey })).toMatchObject({
    creatorSession: { sessionKey: startedKey, spawnDepth: 2 },
    permissionMode: "guarded",
  });

  await gateway.client.request("sessions.patch", {
    key: creatorKey,
    archived: true,
    expectedSessionId: loadSessionEntry({ agentId: "main", sessionKey: creatorKey })?.sessionId,
  });
  await vi.waitFor(() =>
    expect(loadSessionEntry({ agentId: "main", sessionKey: childKey })?.archivedAt).toBeTypeOf(
      "number",
    ),
  );
  await gateway.client.request("sessions.delete", { key: creatorKey, deleteTranscript: true });
  for (const key of [startedKey, idleKey]) {
    expect(loadSessionEntry({ agentId: "main", sessionKey: key })?.archivedAt).toBeUndefined();
  }
  await start(startedKey, opening);
}, 90_000);

it("keeps a session created from an incognito chat incognito", async () => {
  const marker = "PROVENANCE_SOURCE_incognito_creator";
  let created: Record<string, unknown> | undefined;
  registerProofModelScript(marker, ({ tools, result }) => {
    if (!tools.length) {
      return { text: "Session" };
    }
    created = result;
    return result ? { text: "Done" } : { tool: { name: "sessions_create", args: {} } };
  });
  const creator = await gateway.client.request<{ key: string }>("sessions.create", {
    agentId: "main",
    incognito: true,
  });
  await start(creator.key, marker);
  assert(typeof created?.sessionKey === "string", JSON.stringify(created));
  expect(isIncognitoSessionKey(created.sessionKey)).toBe(true);
}, 60_000);
