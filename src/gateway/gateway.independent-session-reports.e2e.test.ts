import { randomUUID } from "node:crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { assert, expect, it, vi } from "vitest";
import { loadSessionEntry } from "../config/sessions/session-accessor.js";
import { readSessionTranscriptRunId } from "../sessions/transcript-events.js";
import { recordAgentProvenance } from "../state/agent-provenance.js";
import {
  enableProofSessionOrchestrator,
  expectProofIdle,
  gateway,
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

it("keeps the agent attribution after steering", async ({ signal }) => {
  const marker = "PROVENANCE_SOURCE_steered_creation";
  const sessionKey = "agent:research:dashboard:steered-creation";
  const guidance = `${marker}_guidance`;
  using steering = await observeProofSteeringAdmission(guidance);
  const brief = marker + "_BRIEF";
  let created: Record<string, unknown> | undefined;
  registerProofModelScript(marker, async ({ prompt, tools, result, output }) => {
    if (!tools.length) {
      return { text: "Session" };
    }
    if (prompt.includes(brief)) {
      return { text: "Started" };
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
    if (output === undefined) {
      return { tool: { name: "sessions_create", args: { message: brief } } };
    }
    created = result;
    return { text: "Done" };
  });
  const run = start(sessionKey, marker);
  await run;
  assert(typeof created?.sessionKey === "string");
  const history = await gateway.client.request<{ messages: unknown[] }>("chat.history", {
    sessionKey: created.sessionKey,
  });
  expect(history.messages).toContainEqual(
    expect.objectContaining({
      provenance: expect.objectContaining({ kind: "inter_session", sourceSessionKey: sessionKey }),
      __openclaw: expect.objectContaining({ senderId: "agent:research" }),
    }),
  );
}, 60_000);

it.each(["before", "after"])(
  "keeps the saved chat on Stop %s input acceptance",
  async (when) => {
    const marker = `PROVENANCE_SOURCE_stop_${when}`;
    const sessionKey = `agent:research:dashboard:stop-${when}`;
    const agentId = "research";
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
    await waitForProofRun(runId);
    expect(creation).toHaveBeenCalledOnce();
    const result = request.mock.results[0];
    assert(result?.type === "return");
    const saved = await result.value;
    expect(stopped).toMatchObject({ aborted: true });
    assert(isRecord(saved) && typeof saved.key === "string");
    expect(loadSessionEntry({ agentId, sessionKey: saved.key })).toMatchObject({
      sessionId: saved.sessionId,
      createdVia: "spawn",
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

it("sends only the selected agent's independent worker messages as the owner", async () => {
  const marker = "PROVENANCE_SOURCE_orchestrator";
  const parent = "agent:research:dashboard:orchestrator";
  const brief = marker + "_BRIEF";
  const note = marker + "_NOTE";
  const replay = marker + "_REPLAY";
  const afterReplacement = marker + "_REPLACED";
  const inputs: string[] = [];
  let created: Record<string, unknown> | undefined;
  const issued = new Set<string>();
  registerProofModelScript(marker, ({ prompt, tools, input, result }) => {
    if (!tools.length) {
      return { text: "Worker session" };
    }
    if ([brief, note, replay, afterReplacement].some((text) => prompt.includes(text))) {
      inputs.push(JSON.stringify(input));
      return { text: "Worker ready" };
    }
    const step = prompt.includes(marker + "_CREATE")
      ? brief
      : prompt.includes(marker + "_SEND")
        ? note
        : afterReplacement;
    if (issued.has(step)) {
      if (step === brief) {
        created = result;
      } else {
        expect(result).toMatchObject({ status: "ok", reply: "Worker ready" });
      }
      return { text: "Done" };
    }
    issued.add(step);
    if (step === brief) {
      return { tool: { name: "sessions_create", args: { message: brief } } };
    }
    return {
      tool: {
        name: "sessions_send",
        args: { sessionKey: created?.sessionKey, message: step, timeoutSeconds: 30 },
      },
    };
  });
  await start(parent, marker + "_CREATE");
  const sessionKey = created?.sessionKey;
  assert(typeof sessionKey === "string");
  await start(parent, marker + "_SEND");
  await start(sessionKey, replay);
  expect(inputs).toHaveLength(3);
  for (const text of [brief, note, replay]) {
    expect(inputs[2]).toContain(text);
  }
  expect(inputs.join("")).not.toMatch(
    /isUser=false|Inter-session message|Spawning-parent assignment|routed by OpenClaw|This turn's final text is private|separate message to the source conversation/,
  );
  const history = await gateway.client.request<{ messages: unknown[] }>("chat.history", {
    sessionKey,
  });
  const messages = history.messages.filter(isRecord).filter((row) => row.role === "user");
  expect(messages).toHaveLength(3);
  const direct = messages[2];
  assert(isRecord(direct?.["__openclaw"]));
  const owner = direct["__openclaw"].senderIdentity;
  expect(owner).toMatchObject({ type: "profile", id: expect.any(String) });
  expect(messages[1]?.provenance).toEqual({ kind: "external_user", sourceTool: "sessions_send" });
  for (const row of messages) {
    expect(row.provenance).toMatchObject({ kind: "external_user" });
    expect(row["__openclaw"]).toMatchObject({ senderIdentity: owner });
    expect(row.senderSession).toBeUndefined();
    expect(row.senderLabel ?? "").not.toMatch(/^Forwarded/);
    expect(JSON.stringify(row)).not.toContain("agent:research");
  }
  expect(loadSessionEntry({ sessionKey, agentId: "research" })).toMatchObject({
    createdVia: "spawn",
    createdIndependently: true,
    spawnedBy: parent,
  });
  await recordAgentProvenance("research", { createdVia: "agent", creatorAgentId: "deployment" });
  await start(parent, marker + "_AGAIN");
  expect(inputs.at(-1)).toContain("isUser=false");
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
  const history = await gateway.client.request<{ messages: unknown[] }>("chat.history", {
    sessionKey: childKey,
  });
  for (const text of [opening, note]) {
    const row = history.messages
      .filter(isRecord)
      .find((item) => JSON.stringify(item.content).includes(text));
    expect(row).toMatchObject({
      provenance: { kind: "inter_session", sourceSessionKey: parentKey },
      ...(text === note
        ? { senderLabel: "Forwarded from main" }
        : { __openclaw: { senderId: "agent:main" } }),
    });
  }
  expect({
    opening: { status: openingOutcome.status, modelCalls: openingPrompts.length },
    note: { result: sent, modelCalls: notePrompts.length },
  }).toMatchObject({
    opening: { status: "ok", modelCalls: 2 },
    note: { result: { status: "no_reply", sessionKey: childKey }, modelCalls: 1 },
  });
}, 60_000);
