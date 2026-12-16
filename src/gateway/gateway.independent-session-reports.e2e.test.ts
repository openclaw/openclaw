import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { assert, expect, it, vi } from "vitest";
import { createSolidPngBuffer } from "../../test/helpers/image-fixtures.js";
import { resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import { loadSessionEntry } from "../config/sessions/session-accessor.js";
import { readSessionTranscriptRunId } from "../sessions/transcript-events.js";
import { recordAgentProvenance } from "../state/agent-provenance.js";
import { testInlineWorkerReply } from "./gateway.orchestrator-inline.test-support.js";
import {
  enableProofSessionOrchestrator,
  expectProofIdle,
  gateway,
  gatewayContext,
  observeProofSteeringAdmission,
  registerProofModelScript,
  waitForProofRun,
} from "./gateway.sessions-send-provenance.test-support.js";

enableProofSessionOrchestrator("research");

async function start(sessionKey: string, message: string) {
  const run = await gateway.client.request<{ runId: string }>("chat.send", {
    sessionKey,
    message,
    idempotencyKey: randomUUID(),
  });
  const outcome = await waitForProofRun(run.runId);
  expect(outcome, JSON.stringify({ message, outcome })).toMatchObject({ status: "ok" });
  await expectProofIdle();
}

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
  expect(child).toMatchObject({ createdVia: "spawn", parentSessionKey: sessionKey });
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

it.each(["", "Approved chart."])(
  "publishes the reviewed image once with caption %j and recognizes a media-only worker reply",
  async (caption) => {
    const id = caption ? "caption" : "image";
    const marker = `PROVENANCE_SOURCE_worker_media_${id}`;
    const coordinator = `agent:research:dashboard:worker-media-${id}`;
    const image = async (agent: string) => {
      const dir = resolveAgentWorkspaceDir(gatewayContext.getRuntimeConfig(), agent);
      await mkdir(dir, { recursive: true });
      const file = path.join(dir, `${agent}-${id}.png`);
      await writeFile(
        file,
        createSolidPngBuffer(1, 1, { r: agent === "main" ? 0 : 255, g: 64, b: 128 }),
      );
      return file;
    };
    const draft = await image("main");
    const reviewed = await image("research");
    const release = Promise.withResolvers<void>();
    let worker: string | undefined;
    let sent = false;
    const notices: string[] = [];
    registerProofModelScript(marker, async ({ prompt, modelInput, tools, result }) => {
      if (!tools.length) {
        return { text: "Chart" };
      }
      if (prompt.includes(`${marker}_DRAW`)) {
        await release.promise;
        return { text: `MEDIA:${draft}` };
      }
      if (modelInput.includes("Read the conversation with sessions_history")) {
        notices.push(modelInput);
        return { text: `${caption ? caption + "\n" : ""}MEDIA:${reviewed}` };
      }
      if (!worker && typeof result?.sessionKey === "string") {
        worker = result.sessionKey;
      }
      if (!worker) {
        return { tool: { name: "sessions_create", args: { agentId: "main" } } };
      }
      if (!sent) {
        sent = true;
        return {
          tool: {
            name: "sessions_send",
            args: {
              sessionKey: worker,
              message: `${marker}_DRAW`,
              mode: "followup",
              timeoutSeconds: 0,
            },
          },
        };
      }
      return {
        tool: { name: "sessions_yield", args: { acknowledgment: "Waiting for the chart." } },
      };
    });
    try {
      const { runId } = await gateway.client.request<{ runId: string }>("chat.send", {
        sessionKey: coordinator,
        message: `${marker}_START`,
        idempotencyKey: randomUUID(),
      });
      expect(await waitForProofRun(runId)).toMatchObject({ status: "ok" });
    } finally {
      release.resolve();
    }
    await expectProofIdle();
    assert(worker);
    const visible = async (sessionKey: string) =>
      (
        await gateway.client.request<{ messages: unknown[] }>("chat.history", {
          sessionKey,
          limit: 40,
        })
      ).messages
        .filter(isRecord)
        .filter((m) => m.role === "assistant" && m.display !== false)
        .map((m) => JSON.stringify(m.content));
    const charts = (messages: string[]) =>
      messages.filter((text) => text.includes("/api/chat/media/outgoing/"));
    expect.soft(charts(await visible(worker))).toHaveLength(1);
    expect.soft(notices).toEqual([expect.stringContaining("Worker turn finished. Session:")]);
    expect(notices.join("")).not.toContain(draft);
    const owner = await visible(coordinator);
    const answers = charts(owner);
    expect.soft(answers).toHaveLength(1);
    if (caption) {
      expect.soft(owner.filter((text) => text.includes(caption))).toEqual(answers);
    }
    expect(owner.join("")).not.toContain("MEDIA:");
  },
);

it("continues after the owner turn and replies after the worker chat is archived", async () => {
  const marker = "PROVENANCE_SOURCE_worker_continuation";
  const coordinator = "agent:research:dashboard:worker-continuation";
  const release = Promise.withResolvers<void>();
  let worker: string | undefined;
  let workerSessionId: string | undefined;
  let sent = false;
  let followed = false;
  let delivery: unknown;
  let yieldRefusal: unknown;
  let attemptedRedirect = false;
  let redirect: unknown;
  let attemptedNewRoot = false;
  let newRoot: unknown;
  const received: string[] = [];
  const workerDelivery: { message: boolean; privateFinal: boolean }[] = [];
  const answers: string[] = [];
  const inspected = new Set<string>();
  registerProofModelScript(
    marker,
    async ({ prompt, modelInput, tools, result, output, privateFinal }) => {
      if (!tools.length) {
        return { text: "Worker conversation" };
      }
      if (prompt.includes(`${marker}_FIRST`)) {
        received.push(modelInput);
        workerDelivery.push({ message: tools.includes("message"), privateFinal });
        await release.promise;
        return { text: `${marker}_DRAFT` };
      }
      if (prompt.includes(`${marker}_SECOND`)) {
        received.push(modelInput);
        workerDelivery.push({ message: tools.includes("message"), privateFinal });
        return { text: `${marker}_FINAL` };
      }
      const notice = modelInput.includes(
        "Read the conversation with sessions_history and check the assignment.",
      );
      if (notice && !inspected.has(modelInput)) {
        inspected.add(modelInput);
        expect(modelInput).not.toContain(`${marker}_DRAFT`);
        expect(modelInput).not.toContain(`${marker}_FINAL`);
        return { tool: { name: "sessions_history", args: { sessionKey: worker, limit: 4 } } };
      }
      if (
        notice &&
        (attemptedRedirect || JSON.stringify(result?.messages)?.includes(`${marker}_FINAL`))
      ) {
        if (!attemptedRedirect) {
          attemptedRedirect = true;
          return {
            tool: {
              name: "sessions_send",
              args: {
                sessionKey: unrelated.key,
                message: `${marker}_REDIRECT`,
                mode: "followup",
                timeoutSeconds: 0,
              },
            },
          };
        }
        if (!attemptedNewRoot) {
          redirect = result ?? { error: output };
          attemptedNewRoot = true;
          return { tool: { name: "sessions_create", args: { agentId: "main", asUser: true } } };
        }
        newRoot = result ?? { error: output };
        await gateway.client.request("sessions.patch", {
          key: worker,
          expectedSessionId: workerSessionId,
          archived: true,
        });
        answers.push("final");
        return { text: "The revised draft passed review." };
      }
      if (notice && (followed || JSON.stringify(result?.messages)?.includes(`${marker}_DRAFT`))) {
        if (followed) {
          return { text: "Continuing" };
        }
        answers.push("draft");
        followed = true;
        return {
          tool: {
            name: "sessions_send",
            args: {
              sessionKey: worker,
              message: `${marker}_SECOND`,
              mode: "followup",
              timeoutSeconds: 0,
            },
          },
        };
      }
      if (!worker && typeof result?.sessionKey === "string") {
        assert(typeof result.sessionId === "string");
        worker = result.sessionKey;
        workerSessionId = result.sessionId;
      }
      if (!worker) {
        return { tool: { name: "sessions_create", args: { agentId: "main" } } };
      }
      if (!sent) {
        sent = true;
        return {
          tool: {
            name: "sessions_send",
            args: {
              sessionKey: worker,
              message: `${marker}_FIRST`,
              mode: "followup",
              timeoutSeconds: 0,
            },
          },
        };
      }
      if (!delivery) {
        delivery = result;
        return {
          tool: { name: "sessions_yield", args: { acknowledgment: "Waiting for the draft." } },
        };
      }
      yieldRefusal = result;
      return { text: "Waiting" };
    },
  );
  const unrelated = await gateway.client.request<{ key: string }>("sessions.create", {
    agentId: "main",
  });
  try {
    const { runId } = await gateway.client.request<{ runId: string }>("chat.send", {
      sessionKey: coordinator,
      message: `${marker}_START`,
      idempotencyKey: randomUUID(),
    });
    expect(await waitForProofRun(runId)).toMatchObject({ status: "ok" });
  } finally {
    release.resolve();
  }
  await expectProofIdle();
  expect(delivery).toMatchObject({ status: "accepted", delivery: { status: "pending" } });
  expect(yieldRefusal).toBeUndefined();
  expect(answers).toEqual(["draft", "final"]);
  expect(inspected.size).toBe(2);
  const history = await gateway.client.request<{ messages: unknown[] }>("chat.history", {
    sessionKey: coordinator,
    limit: 80,
  });
  const visible = history.messages
    .filter(isRecord)
    .filter((m) => m.role === "assistant" && m.display !== false)
    .map((m) => JSON.stringify(m.content));
  expect(visible.filter((text) => text.includes("The revised draft passed review."))).toHaveLength(
    1,
  );
  expect(visible.filter((text) => text.includes("Continuing"))).toHaveLength(0);
  expect(
    visible.some(
      (text) =>
        text.includes("Read the conversation with sessions_history") ||
        text.includes(`${marker}_FINAL`),
    ),
  ).toBe(false);
  expect(redirect).toMatchObject({
    error: expect.stringContaining("only continue its original conversation"),
  });
  expect(newRoot).toMatchObject({
    error: expect.stringContaining("Ask for a child session using normal delegation rules"),
  });
  expect(newRoot).not.toHaveProperty("sessionKey");
  expect(received).toHaveLength(2);
  expect(workerDelivery).toEqual([
    { message: true, privateFinal: false },
    { message: true, privateFinal: false },
  ]);
  for (const input of received) {
    expect(input).not.toContain("[Inter-session message]");
    expect(input).not.toContain("This turn's final text is private");
  }
  assert(worker);
  const entry = loadSessionEntry({ agentId: "main", sessionKey: worker });
  expect(entry?.archivedAt).toBeTypeOf("number");
  expect(entry?.parentSessionKey).toBeUndefined();
  expect(entry?.permissionMode).toBe("read-only");
}, 60000);

testInlineWorkerReply("research", "loses history access before completion", "revoke");
testInlineWorkerReply("research", "has locked model selection", "locked");

it("lets only a direct owner turn create a top-level worker as the user and exchange messages", async ({
  signal,
}) => {
  const marker = "PROVENANCE_SOURCE_orchestrator";
  const orchestrator = "agent:research:dashboard:orchestrator";
  const restricted = "agent:deployment:dashboard:restricted";
  const issued = new Set<string>();
  const results = new Map<string, Record<string, unknown> | undefined>();
  const tools = new Map<string, string[]>();
  const prompts = new Map<string, string>();
  const notices: string[] = [];
  const guidance = `${marker}_GUIDANCE`;
  using steering = await observeProofSteeringAdmission(guidance);
  registerProofModelScript(
    marker,
    async ({ prompt, modelInput, result, output, tools: available, sessionCreateParameters }) => {
      if (!available.length) {
        return { text: "Worker session" };
      }
      const step = prompt.split(`${marker}_`)[1]?.split(/\W/)[0] ?? "";
      tools.set(step, available);
      if (
        modelInput.includes("Read the conversation with sessions_history and check the assignment.")
      ) {
        notices.push(modelInput);
        return { text: "Received" };
      }
      prompts.set(step, modelInput);
      if (step === "CREATE" || step === "PEER") {
        expect(sessionCreateParameters).toHaveProperty("properties.asUser");
      } else if (step === "RESTRICTED") {
        expect(sessionCreateParameters).not.toHaveProperty("properties.asUser");
      }
      if (step === "OPEN" || step === "MANUAL") {
        return { text: "Worker started" };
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
      if (["CHECK", "UNRELATED", "GUIDANCE"].includes(step)) {
        return { text: "Worker ready" };
      }
      if (issued.has(step)) {
        results.set(step, result ?? { error: output });
        return { text: "Done" };
      }
      issued.add(step);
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
        return {
          tool: {
            name: "sessions_send",
            args: {
              sessionKey: own ? results.get("EMPTY")?.sessionKey : manual.key,
              message: `${marker}_${own ? "BRIEF" : "UNRELATED"}`,
              mode: "followup",
              timeoutSeconds: 0,
            },
          },
        };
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
  await start(orchestrator, `${marker}_SEND`);
  expect(results.get("SEND")).toMatchObject({ status: "ok", sessionKey, reply: "Worker ready" });
  await start(restricted, `${marker}_RESTRICTED`);
  await start(restricted, `${marker}_RELAY`);
  const busy = start(sessionKey, `${marker}_BUSY`);
  await busy;
  expect(results.get("STEER")).toMatchObject({ status: "accepted", targetDisposition: "steered" });
  expect(tools.get("GUIDANCE")?.toSorted()).toEqual(tools.get("BUSY")?.toSorted());
  await start(orchestrator, `${marker}_EMPTY`);
  await start(orchestrator, `${marker}_ASSIGN`);
  expect(results.get("ASSIGN")).toMatchObject({
    status: "accepted",
    sessionKey: results.get("EMPTY")?.sessionKey,
  });
  expect(notices).toEqual([expect.stringContaining("without a visible answer")]);
  await start(orchestrator, `${marker}_OTHER`);
  expect(prompts.get("UNRELATED")).toContain("[Inter-session message]");
  expect(results.get("EMPTY")?.sessionKey).toMatch(/^agent:research:dashboard:/);
  for (const step of ["OPEN", "CHECK", "BRIEF", "GUIDANCE"]) {
    expect.soft(prompts.get(step), step).toContain(`${marker}_${step}`);
    expect.soft(prompts.get(step), step).not.toContain("[Owner-delegated request]");
    expect.soft(prompts.get(step), step).not.toContain("Handle this request on behalf of");
    expect.soft(prompts.get(step), step).not.toContain("[Inter-session message]");
  }
  expect(prompts.get("PEER")).toContain("[Inter-session message]");
  const history = await gateway.client.request<{ messages: unknown[] }>("chat.history", {
    sessionKey,
  });
  for (const [step, sourceTool] of [
    ["OPEN", "sessions_create"],
    ["CHECK", "sessions_send"],
    ["GUIDANCE", "sessions_send"],
  ]) {
    const entry = history.messages.find(
      (message) =>
        isRecord(message) && JSON.stringify(message.content)?.includes(`${marker}_${step}`),
    );
    expect(entry, step).toMatchObject({
      provenance: { kind: "inter_session", sourceSessionKey: orchestrator, sourceTool },
    });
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
    expect(entry).toMatchObject({ spawnedBy: parentKey, spawnDepth: 1 });
    if (independent) {
      await gateway.client.request("sessions.reset", { key: childKey });
      expect(loadSessionEntry({ agentId: "main", sessionKey: childKey })).toMatchObject({
        createdIndependently: true,
        spawnedBy: parentKey,
        spawnDepth: 1,
      });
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
    spawnedBy: parentKey,
    spawnDepth: 1,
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
