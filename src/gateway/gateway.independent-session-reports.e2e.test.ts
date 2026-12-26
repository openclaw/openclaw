import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { assert, expect, it, vi } from "vitest";
import { createSolidPngBuffer } from "../../test/helpers/image-fixtures.js";
import { createDeferred } from "../../test/helpers/promise.js";
import { resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import { RUNTIME_EVENT_USER_PROMPT } from "../agents/internal-runtime-context.js";
import { enqueueSessionEventForHost } from "../auto-reply/reply/session-event-handoff.js";
import { loadSessionEntry, updateSessionEntry } from "../config/sessions/session-accessor.js";
import { withPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import {
  captureSessionEventTarget,
  createSessionEventEnqueuer,
} from "../plugins/runtime/runtime-session-events.js";
import * as controllerSteer from "../sessions/session-controller.steer.js";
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
import { initializeRepository } from "./server.sessions.create.projects.test-support.js";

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

it("starts a worker in a new worktree of the project it picks", async ({ signal }) => {
  const marker = "PROVENANCE_SOURCE_project";
  const sessionKey = "agent:research:dashboard:project";
  const root = path.dirname(resolveAgentWorkspaceDir(gatewayContext.getRuntimeConfig(), "main"));
  const repo = await initializeRepository(root, "widget");
  const project = await gateway.client.request<{ id: string }>("projects.register", {
    path: repo,
    name: "Widget",
  });
  let listed: Record<string, unknown> | undefined;
  let created: Record<string, unknown> | undefined;
  registerProofModelScript(marker, ({ tools, result }) => {
    if (!tools.length || created) {
      return { text: "Done" };
    }
    if (listed) {
      created = result;
      return { text: "Done" };
    }
    if (result) {
      listed = result;
      assert(Array.isArray(result.projects));
      return {
        tool: {
          name: "sessions_create",
          args: { agentId: "main", label: "Widget task", projectId: result.projects[0].id },
        },
      };
    }
    return { tool: { name: "session_project", args: { action: "list" } } };
  });
  await gateway.client.request("sessions.create", { key: sessionKey, agentId: "research" });
  await start(sessionKey, marker, signal);
  expect(created).toMatchObject({ runStarted: false });
  assert(typeof created?.sessionKey === "string");
  const worker = loadSessionEntry({ agentId: "main", sessionKey: created.sessionKey });
  expect(worker).toMatchObject({
    createdVia: "operator",
    createdActor: { type: "human", source: "profile" },
    projectId: project.id,
    worktree: { repoRoot: repo, branch: expect.stringMatching(/^openclaw\/widget-task-/) },
  });
  assert(worker?.spawnedCwd);
  expect(worker.spawnedCwd).not.toBe(repo);
  expect(await readFile(path.join(worker.spawnedCwd, "README.md"), "utf8")).toBe("widget\n");
});

it.for(["before", "after"])(
  "keeps the saved chat on Stop (%s input acceptance)",
  { timeout: 60_000 },
  async (when, { signal }) => {
    const marker = `PROVENANCE_SOURCE_stop_${when}`;
    const sessionKey = `agent:research:dashboard:stop-${when}`;
    const agentId = "main";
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
      return { tool: { name: "sessions_create", args: { agentId, message: brief } } };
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
    await waitForProofRun(runId, signal);
    expect(creation).toHaveBeenCalledOnce();
    const result = request.mock.results[0];
    assert(result?.type === "return");
    const saved = await result.value;
    expect(stopped).toMatchObject({ aborted: true });
    assert(isRecord(saved) && typeof saved.key === "string");
    expect(loadSessionEntry({ agentId, sessionKey: saved.key })).toMatchObject({
      sessionId: saved.sessionId,
      createdVia: "operator",
    });
    expect(saved.runStarted, JSON.stringify(saved.runError)).toBe(when === "after");
    if (when === "after") {
      expect(await waitForProofRun(saved.runId, signal)).toMatchObject({ status: "ok" });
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
);

it.for(["opening", "followup"])(
  "keeps the %s worker image when permissions change after preparation",
  async (kind, { signal }) => {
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
    await start(coordinator, `${marker}_START`, signal);
    expect(preparedMode).toBe(kind === "opening" ? "read-only" : "guarded");
    assert(worker);
    expect(loadSessionEntry({ agentId: "main", sessionKey: worker })?.permissionMode).toBe(
      "guarded",
    );
    const answers = await visibleAnswers(worker);
    expect(answers.filter((text) => text.includes("/api/chat/media/outgoing/"))).toHaveLength(1);
  },
);

it("lets the trusted agent create and message workers as the owner however its turn starts", async ({
  signal,
}) => {
  const marker = "PROVENANCE_SOURCE_orchestrator";
  const orchestrator = "agent:research:dashboard:orchestrator";
  const restricted = "agent:deployment:dashboard:restricted";
  const issued = new Set<string>();
  const results = new Map<string, Record<string, unknown> | undefined>();
  const tools = new Map<string, string[]>();
  const parameters = new Map<string, Record<string, unknown>>();
  const prompts = new Map<string, string>();
  let wakeStep = 0;
  const guidance = `${marker}_GUIDANCE`;
  registerProofModelScript(
    marker,
    async ({ prompt, modelInput, result, output, tools: available, toolParameters }) => {
      if (!available.length) {
        return { text: "Worker session" };
      }
      const step = prompt.split(`${marker}_`)[1]?.split(/\W/)[0] ?? "";
      tools.set(step, available);
      prompts.set(step, modelInput);
      if (step === "CREATE" || step === "PEER") {
        expect(toolParameters.sessions_create).not.toHaveProperty("properties.asUser");
      }
      if (step === "CREATE" || step === "RELAY") {
        parameters.set(step, toolParameters);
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
          "OTHERWORKER",
          "AMEND",
          "WOKEN",
          "NEXT",
        ].includes(step)
      ) {
        return { text: "Worker ready" };
      }
      if (step === "WAKE") {
        if (wakeStep > 0) {
          results.set(`WAKE${wakeStep}`, result ?? { error: output });
        }
        const action = ["REVISION", "OTHERWORKER", "AMEND", "SPAWN"][wakeStep++];
        if (!action) {
          return { text: "Done" };
        }
        if (action === "SPAWN") {
          return {
            tool: {
              name: "sessions_create",
              args: { agentId: "main", message: `${marker}_WOKEN` },
            },
          };
        }
        return {
          tool: {
            name: "sessions_send",
            args: {
              sessionKey: results.get(action === "OTHERWORKER" ? "EMPTY" : "CREATE")?.sessionKey,
              mode: "followup",
              message: `${marker}_${action}`,
            },
          },
        };
      }
      if (issued.has(step)) {
        results.set(step, result ?? { error: output });
        return { text: "Done" };
      }
      issued.add(step);
      if (step === "LOOP") {
        return proofSend(results.get("CREATE")?.sessionKey, `${marker}_REPORT`, "followup");
      }
      if (step === "REPORT") {
        return proofSend(orchestrator, `${marker}_REPORTED`, "followup");
      }
      if (step === "REPORTED") {
        return proofSend(results.get("CREATE")?.sessionKey, `${marker}_NEXT`, "followup");
      }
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
            agentId: "main",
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
  expect(await waitForProofRun(manual.runId, signal)).toMatchObject({ status: "ok" });
  const direct = loadSessionEntry({ sessionKey: manual.key, agentId: "main" });
  expect(direct?.permissionMode).toBe("read-only");
  expect(tools.get("MANUAL")).toContain("read");
  expect(tools.get("MANUAL")).not.toContain("write");
  await start(orchestrator, `${marker}_CREATE`, signal);
  const created = results.get("CREATE");
  expect(created).toMatchObject({ runStarted: true, runId: expect.any(String) });
  const sessionKey = created?.sessionKey;
  if (typeof sessionKey !== "string") {
    throw new Error(`Missing worker: ${JSON.stringify(created)}`);
  }
  expect(await waitForProofRun(created?.runId, signal)).toMatchObject({ status: "ok" });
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
  await start(orchestrator, `${marker}_EMPTY`, signal);
  await start(orchestrator, `${marker}_SEND`, signal);
  expect(results.get("SEND")).toMatchObject({ status: "ok", sessionKey, reply: "Worker ready" });
  await withPluginRuntimeGatewayRequestScope(
    {
      pluginId: "provenance-sink",
      resolveGatewayContext: gatewayContext.resolveGatewayContext,
      isWebchatConnect: () => false,
    },
    async () => {
      const enqueue = createSessionEventEnqueuer(enqueueSessionEventForHost);
      const receipt = enqueue(`${marker}_WAKE`, {
        agentId: "research",
        sessionKey: orchestrator,
        expectedTarget: await captureSessionEventTarget("research", orchestrator),
        presentation: "internal",
        idempotencyKey: "WAKE",
      });
      expect(await receipt.settled).toMatchObject({ status: "completed" });
      await expectProofIdle();
    },
  );
  for (const step of [1, 2, 3]) {
    expect(results.get(`WAKE${step}`), `WAKE${step}`).toMatchObject({ status: "accepted" });
  }
  const woken = results.get("WAKE4");
  expect(woken).toMatchObject({ runStarted: true });
  assert(typeof woken?.sessionKey === "string");
  expect(await waitForProofRun(woken.runId, signal)).toMatchObject({ status: "ok" });
  const wokenWorker = loadSessionEntry({ sessionKey: woken.sessionKey, agentId: "main" });
  expect(wokenWorker).toMatchObject({ createdVia: "operator", createdActor: owner });
  expect(wokenWorker?.parentSessionKey).toBeUndefined();
  await start(orchestrator, `${marker}_LOOP`, signal);
  await vi.waitFor(() => expect(results.get("REPORTED")).toBeDefined(), { timeout: 20_000 });
  expect(results.get("REPORTED")).toMatchObject({ status: "accepted", sessionKey });
  await vi.waitFor(() => expect(prompts.has("NEXT")).toBe(true), { timeout: 20_000 });
  await expectProofIdle();
  await start(restricted, `${marker}_RELAY`, signal);
  const coordinator = parameters.get("CREATE");
  const peer = parameters.get("RELAY");
  expect(coordinator).toHaveProperty("sessions_send.properties.mode");
  expect(coordinator).toHaveProperty("sessions_yield.properties.message");
  for (const field of [
    "sessions_create.properties.message",
    "sessions_send.properties.timeoutSeconds",
    "sessions_send.properties.label",
    "sessions_send.properties.agentId",
    "sessions_yield.properties.waitFor",
  ]) {
    expect(coordinator).not.toHaveProperty(field);
    expect(peer).toHaveProperty(field);
  }
  const correct = start(orchestrator, `${marker}_CORRECT`, signal);
  await correct;
  expect(results.get("CHANGE")).toMatchObject({
    sessionKey,
    status: "accepted",
    targetDisposition: "queued",
  });
  using steering = await observeProofSteeringAdmission(guidance);
  const busy = start(sessionKey, `${marker}_BUSY`, signal);
  await busy;
  expect(results.get("STEER")).toMatchObject({ status: "accepted", targetDisposition: "steered" });
  expect(tools.get("GUIDANCE")?.toSorted()).toEqual(tools.get("BUSY")?.toSorted());
  await start(orchestrator, `${marker}_ASSIGN`, signal);
  expect(results.get("ASSIGN")).toMatchObject({
    status: "accepted",
    sessionKey: results.get("EMPTY")?.sessionKey,
    delivery: { status: "skipped" },
  });
  await start(orchestrator, `${marker}_OTHER`, signal);
  expect(prompts.has("UNRELATED")).toBe(false);
  expect(results.get("EMPTY")?.sessionKey).toMatch(/^agent:research:dashboard:/);
  for (const step of [
    "OPEN",
    "CHECK",
    "CORRECTED",
    "BRIEF",
    "GUIDANCE",
    "REVISION",
    "AMEND",
    "NEXT",
  ]) {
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
  for (const step of ["OPEN", "CHECK", "CORRECTED", "GUIDANCE", "REVISION", "AMEND", "NEXT"]) {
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
  await start(orchestrator, `${marker}_REPLACED`, signal);
  expect(results.get("PEER")).toMatchObject({ runStarted: true });
  const refusal = results.get("REPLACED");
  expect(refusal).toMatchObject({ error: expect.stringContaining("trusted agent") });
  expect(refusal).not.toHaveProperty("sessionKey");
}, 60_000);

it("shows independent session reports while keeping supervised coordination private", async ({
  signal,
}) => {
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
    await start(parentKey, `${marker}_CREATE`, signal);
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
    await start(childKey, `${marker}_SEND`, signal);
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

it("keeps an independent opening's result obligation while accepting its peer silence", async ({
  signal,
}) => {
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
  await start(parentKey, `${marker}_CREATE`, signal);
  expect(created).toMatchObject({ runStarted: true });
  const childKey = created?.sessionKey;
  if (typeof childKey !== "string" || typeof created?.runId !== "string") {
    throw new Error(`sessions_create did not start a run: ${JSON.stringify(created)}`);
  }
  const openingOutcome = await waitForProofRun(created?.runId, signal);
  await expectProofIdle();
  expect(loadSessionEntry({ agentId: "main", sessionKey: childKey })).toMatchObject({
    createdIndependently: true,
    spawnedBy: parentKey,
    spawnDepth: 1,
  });

  await start(parentKey, `${marker}_SEND`, signal);
  expect({
    opening: { status: openingOutcome.status, modelCalls: openingPrompts.length },
    note: { result: sent, modelCalls: notePrompts.length },
  }).toMatchObject({
    opening: { status: "ok", modelCalls: 2 },
    note: { result: { status: "no_reply", sessionKey: childKey }, modelCalls: 1 },
  });
}, 60_000);

it("skips automatic subagent settlement for async follow-ups to independent sessions", async () => {
  for (const independent of [true, false]) {
    const marker = `PROVENANCE_SOURCE_followup_settlement_${independent}`;
    const parentKey = `agent:main:dashboard:followup-settlement-${independent}`;
    const explicitMessage = `${marker}_EXPLICIT_REPORT`;
    const settlementPrompts: string[] = [];
    const completedTasks: string[] = [];
    const busyStarted = createDeferred();
    const releaseBusy = createDeferred();
    let createIssued = false;
    let followup1Issued = false;
    let followup2Issued = false;
    let reportIssued = false;
    let steerIssued = false;
    let created: Record<string, unknown> | undefined;
    let childKey: string | undefined;
    let followup1: Record<string, unknown> | undefined;
    let followup2: Record<string, unknown> | undefined;
    let explicitReport: Record<string, unknown> | undefined;
    let steerReceipt: Record<string, unknown> | undefined;
    registerProofModelScript(marker, async (request) => {
      if (request.tools.length === 0) {
        return { text: "Followup settlement" };
      }
      const { modelInput, prompt, result } = request;
      if (
        modelInput.includes(RUNTIME_EVENT_USER_PROMPT) ||
        modelInput.includes("[Subagent Context]") ||
        modelInput.includes("sourceTool=subagent_announce") ||
        modelInput.includes("sourceTool=subagent_settle")
      ) {
        settlementPrompts.push(modelInput);
        return { text: `${marker}_SETTLED` };
      }
      if (prompt.includes(`${marker}_CREATE`)) {
        if (!createIssued) {
          createIssued = true;
          return {
            tool: {
              name: independent ? "sessions_create" : "sessions_spawn",
              args: independent
                ? { label: marker }
                : { task: `${marker}_INIT`, visible: true, label: marker },
            },
          };
        }
        created = result;
        const key = independent ? result?.sessionKey : result?.childSessionKey;
        if (typeof key === "string") {
          childKey = key;
        }
        return { text: `${marker}_CREATED` };
      }
      if (prompt.includes(`${marker}_INIT`)) {
        return { text: `${marker}_INIT_READY` };
      }
      if (prompt.includes(`${marker}_FOLLOWUP_1`)) {
        if (!followup1Issued) {
          followup1Issued = true;
          return {
            tool: {
              name: "sessions_send",
              args: {
                sessionKey: childKey,
                mode: "followup",
                timeoutSeconds: 0,
                message: `${marker}_TASK_1`,
              },
            },
          };
        }
        followup1 = result;
        return { text: `${marker}_SENT_1` };
      }
      if (prompt.includes(`${marker}_FOLLOWUP_2`)) {
        if (!followup2Issued) {
          followup2Issued = true;
          return {
            tool: {
              name: "sessions_send",
              args: {
                sessionKey: childKey,
                mode: "followup",
                timeoutSeconds: 0,
                message: `${marker}_TASK_2`,
              },
            },
          };
        }
        followup2 = result;
        return { text: `${marker}_SENT_2` };
      }
      if (prompt.includes(`${marker}_TASK_1`)) {
        completedTasks.push("task1");
        return { text: independent ? "NO_REPLY" : `${marker}_DONE_1` };
      }
      if (prompt.includes(`${marker}_TASK_2`)) {
        completedTasks.push("task2");
        return { text: `${marker}_DONE_2` };
      }
      if (prompt.includes(`${marker}_REPORT`)) {
        if (!reportIssued) {
          reportIssued = true;
          return {
            tool: {
              name: "sessions_send",
              args: {
                sessionKey: parentKey,
                message: explicitMessage,
                timeoutSeconds: 0,
              },
            },
          };
        }
        explicitReport = result;
        return { text: `${marker}_REPORTED` };
      }
      if (prompt.includes(explicitMessage)) {
        return { text: `${marker}_REPORT_ACK` };
      }
      if (prompt.includes(`${marker}_BUSY_WORK`)) {
        busyStarted.resolve();
        await releaseBusy.promise;
        return { text: `${marker}_BUSY_DONE` };
      }
      if (prompt.includes(`${marker}_STEER_BUSY`)) {
        if (!steerIssued) {
          steerIssued = true;
          return {
            tool: {
              name: "sessions_send",
              args: {
                sessionKey: childKey,
                mode: "steer",
                timeoutSeconds: 30,
                message: `${marker}_STEER_TASK`,
              },
            },
          };
        }
        steerReceipt = result;
        return { text: `${marker}_STEERED` };
      }
      if (prompt.includes(`${marker}_STEER_TASK`)) {
        completedTasks.push("steer");
        return { text: `${marker}_STEER_DONE` };
      }
      throw new Error(`Unexpected followup settlement prompt ${prompt.slice(0, 300)}`);
    });

    await gateway.client.request("sessions.create", { key: parentKey, agentId: "main" });
    await start(parentKey, `${marker}_CREATE`);
    expect(childKey).toBeDefined();
    if (!childKey) {
      throw new Error(`creation did not return a session key: ${JSON.stringify(created)}`);
    }
    if (independent) {
      expect(created).toMatchObject({ runStarted: false });
      expect(loadSessionEntry({ agentId: "main", sessionKey: childKey })).toMatchObject({
        createdIndependently: true,
        spawnedBy: parentKey,
        spawnDepth: 1,
      });
    } else {
      if (typeof created?.runId === "string") {
        await waitForProofRun(created.runId);
      }
      await expectProofIdle();
      const entry = loadSessionEntry({ agentId: "main", sessionKey: childKey });
      expect(entry).toMatchObject({ spawnedBy: parentKey, spawnDepth: 1 });
      expect(entry?.createdIndependently).toBeUndefined();
      settlementPrompts.length = 0;
    }

    await start(parentKey, `${marker}_FOLLOWUP_1`);
    expect(followup1).toMatchObject({
      status: "accepted",
      delivery: { status: independent ? "skipped" : "pending" },
    });
    expect(typeof followup1?.runId).toBe("string");
    expect(await waitForProofRun(followup1?.runId)).toMatchObject({ status: "ok" });
    await expectProofIdle();

    await start(parentKey, `${marker}_FOLLOWUP_2`);
    expect(followup2).toMatchObject({
      status: "accepted",
      delivery: { status: independent ? "skipped" : "pending" },
    });
    expect(typeof followup2?.runId).toBe("string");
    expect(await waitForProofRun(followup2?.runId)).toMatchObject({ status: "ok" });
    await expectProofIdle();

    expect(completedTasks).toEqual(["task1", "task2"]);

    if (independent) {
      expect(settlementPrompts).toEqual([]);
      await start(childKey, `${marker}_REPORT`);
      expect(explicitReport).toMatchObject({ status: "accepted" });
      expect(typeof explicitReport?.runId).toBe("string");
      expect(await waitForProofRun(explicitReport?.runId)).toMatchObject({ status: "ok" });
      await expectProofIdle();
      const history = await gateway.client.request<{ messages: unknown[] }>("chat.history", {
        sessionKey: parentKey,
        limit: 100,
      });
      const incoming = history.messages
        .filter(isRecord)
        .find(
          (message) =>
            isRecord(message.provenance) &&
            message.provenance.sourceTool === "sessions_send" &&
            JSON.stringify(message.content).includes(explicitMessage),
        );
      expect(incoming).toMatchObject({
        role: "assistant",
        provenance: {
          kind: "inter_session",
          sourceSessionKey: childKey,
          sourceTool: "sessions_send",
        },
      });
      expect(incoming?.display).not.toBe(false);

      const steerSpy = vi
        .spyOn(controllerSteer, "steerSessionControllerOperation")
        .mockImplementationOnce(async () => {
          setTimeout(() => releaseBusy.resolve(), 100);
          return { status: "rejected", reason: "injection_unavailable" };
        });
      const busyTurn = start(childKey, `${marker}_BUSY_WORK`);
      try {
        await busyStarted.promise;
        await start(parentKey, `${marker}_STEER_BUSY`);
        await busyTurn;
        await expectProofIdle();
        expect(steerSpy).toHaveBeenCalledOnce();
      } finally {
        releaseBusy.resolve();
        steerSpy.mockRestore();
      }
      expect(steerReceipt).toMatchObject({
        status: "accepted",
        sessionKey: childKey,
        targetDisposition: "queued",
        delivery: { status: "skipped" },
      });
      expect(typeof steerReceipt?.runId).toBe("string");
      expect(await waitForProofRun(steerReceipt?.runId)).toMatchObject({ status: "ok" });
      await expectProofIdle();
      expect(completedTasks).toEqual(["task1", "task2", "steer"]);
      expect(settlementPrompts).toEqual([]);
    } else {
      await vi.waitFor(() => expect(settlementPrompts.length).toBeGreaterThan(0), {
        timeout: 20_000,
      });
    }
  }
}, 120_000);
