import { normalizeUsage } from "openclaw/plugin-sdk/agent-harness-runtime";
import { createNativeCommandItem } from "./event-projector-command.test-support.js";
import { finalMessage as finalItem } from "./event-projector.compact.test-support.js";
import * as fixture from "./event-projector.compact.test-support.js";
import {
  describe,
  registerCodexEventProjectorTestLifecycle,
  expect,
  it,
  vi,
  createParams,
  createProjector,
  requireRecord,
  expectUsageFields,
  turnWithStatus,
  saveAnswersForSteer,
} from "./event-projector.test-harness.js";
import { takeCodexAssistantItemIds } from "./upstream-prompt-provenance.js";

registerCodexEventProjectorTestLifecycle();

function candidate(itemId: string, status: string, progressText: string, hidden = false) {
  return expect.objectContaining({
    itemId,
    status,
    progressText,
    ...(hidden ? { hideFromChannelProgress: true } : {}),
  });
}

function assistantEvent(itemId: string, text: string, delta = text, assistantAppendBase = "") {
  return {
    stream: "assistant",
    assistantAppendBase,
    data: { itemId, text, delta, occurrenceId: expect.any(String) },
  };
}

function terminalReply(text: string) {
  return {
    text,
    terminalReply: text ? { disposition: "visible", text } : { disposition: "silent" },
  };
}

async function streamFinalAnswer(
  projector: Awaited<ReturnType<typeof createProjector>>,
  id: string,
  text: string,
) {
  await fixture.start(projector, finalItem(id, ""));
  await fixture.delta(projector, text, id);
  await fixture.complete(projector, finalItem(id, text));
}

describe("CodexAppServerEventProjector assistant projection", () => {
  it("publishes only the completed Scribe report, not an earlier draft status", async () => {
    const stale = "Scribe status: done — 5 files read, 4 items saved";
    const report = "Scribe status: done — Nothing new to import";
    const { projector, onAgentEvent } = await fixture.observe({
      toolBindings: {
        knowledge_memory_import_report: (text: string) => (text === stale ? report : undefined),
      },
    });
    const commentary = fixture.message("draft", stale, "commentary");
    await fixture.start(projector, commentary);
    await fixture.delta(projector, stale, "draft");
    await fixture.complete(projector, commentary);
    await streamFinalAnswer(projector, "final", stale);
    await fixture.finish(projector, [finalItem("final", stale)]);

    const result = fixture.result(projector);
    expect(JSON.stringify(onAgentEvent.mock.calls)).not.toContain(stale);
    expect(JSON.stringify(result.messagesSnapshot)).not.toContain(stale);
    expect(result.lastAssistant?.content).toEqual(fixture.text(report));
    expect(result.preparedTerminalReply).toEqual(terminalReply(report));
  });

  it("bounds candidate snapshots while preserving streamed text and selection transitions", async () => {
    const { projector, onAgentEvent } = await fixture.observe();
    const chunk = "Synthetic answer.   ";
    const answer = chunk.repeat(2_000);
    await fixture.start(projector, finalItem("draft", ""));
    await fixture.delta(projector, "  ", "draft");
    for (let index = 0; index < 2_000; index++) {
      await fixture.delta(projector, chunk, "draft");
    }
    await fixture.complete(projector, finalItem("draft", `  ${answer}`));
    const tool = createNativeCommandItem({ id: "late-tool", command: "echo done" });
    await fixture.start(projector, tool);
    await fixture.complete(projector, tool);
    await streamFinalAnswer(projector, "final", "Selected answer.");
    await fixture.finish(projector, [finalItem("final", "Selected answer.")]);

    const candidates = fixture.events(onAgentEvent, "item", "answer_candidate");
    expect(candidates.map((event) => event.data)).toEqual([
      candidate("draft", "candidate", chunk.trim()),
      candidate("draft", "candidate", answer.trim()),
      candidate("draft", "superseded", answer.trim()),
      candidate("final", "candidate", "Selected answer."),
      candidate("final", "selected", "Selected answer."),
    ]);
    expect(
      fixture
        .events(onAgentEvent, "assistant")
        .filter((event) => event.data.itemId === "draft")
        .map((event) => event.data.delta)
        .join(""),
    ).toBe(`  ${answer}`);
    expect(fixture.result(projector).preparedTerminalReply).toEqual(
      terminalReply("Selected answer."),
    );
  });

  it("reopens a superseded candidate even when its next delta is whitespace", async () => {
    const { projector, onAgentEvent } = await fixture.observe();
    for (const id of ["first", "second"]) {
      await fixture.start(projector, finalItem(id, ""));
      await fixture.delta(projector, id, id);
    }
    await fixture.delta(projector, " ", "first");
    expect(
      fixture.events(onAgentEvent, "item", "answer_candidate").map((event) => event.data),
    ).toEqual([
      candidate("first", "candidate", "first"),
      candidate("first", "superseded", "first"),
      candidate("second", "candidate", "second"),
      candidate("second", "superseded", "second"),
      candidate("first", "candidate", "first"),
    ]);
  });

  it.each(["failed"])("retains streamed partial evidence after a %s turn", async (status) => {
    const projector = await createProjector();
    await fixture.start(projector, finalItem("partial", ""));
    await fixture.delta(projector, "Partial work", "partial");
    await projector.handleNotification(turnWithStatus(status));
    expect(fixture.result(projector).assistantTexts).toEqual(["Partial work"]);
  });

  it.each(["failed", "interrupted"])(
    "preserves native %s ownership when the final text is exact silence",
    async (status) => {
      const projector = await createProjector();
      await streamFinalAnswer(projector, "answer", "NO_REPLY");
      await projector.handleNotification(turnWithStatus(status));
      if (status === "interrupted") {
        projector.markAborted();
      }
      const result = fixture.result(projector);
      expect(result.terminal.kind).not.toBe("ok");
      expect(result.preparedTerminalReply).toEqual(terminalReply(""));
      expect(result.assistantTexts).toEqual([]);
    },
  );

  it.each([
    { answer: "Completed answer.", coda: "NO_REPLY", expected: ["Completed answer."] },
    {
      answer: "Completed answer.",
      coda: "NO_REPLY\nNO_REPLY",
      expected: ["Completed answer.", "NO_REPLY"],
    },
  ])("preserves completed answers before final coda $coda", async ({ answer, coda, expected }) => {
    const projector = await createProjector();
    await streamFinalAnswer(projector, "answer", answer);
    await streamFinalAnswer(projector, "coda", coda);
    await fixture.finish(projector, [finalItem("coda", coda)]);
    const result = fixture.result(projector);
    expect(result.assistantTexts).toEqual(expected);
    expect(result.preparedTerminalReply).toEqual(terminalReply(expected.join("\n\n")));
  });

  it.each([
    { source: "live", revised: true },
    { source: "snapshot", revised: true },
    { source: "streamed answers with snapshot-only hooks", revised: true },
    { source: "live", revised: false },
    { source: "snapshot", revised: false },
  ])(
    "discards rejected Stop hook drafts ($source, revised: $revised)",
    async ({ source, revised }) => {
      const projector = await createProjector();
      const items: unknown[] = [];
      for (const id of ["first", "second"]) {
        const draft = finalItem(id, `Rejected ${id} draft.`);
        const prompt = {
          type: "hookPrompt",
          id: `hook-${id}`,
          fragments: [{ text: "Revise the answer.", hookRunId: `stop-${id}` }],
        };
        if (source !== "snapshot") {
          await streamFinalAnswer(projector, draft.id, draft.text);
        }
        if (source === "live") {
          await fixture.complete(projector, prompt);
        }
        items.push(draft, prompt);
      }
      const answers = revised
        ? [finalItem("answer", "Corrected answer."), finalItem("coda", "Supporting details.")]
        : [];
      if (source !== "snapshot") {
        for (const answer of answers) {
          await streamFinalAnswer(projector, answer.id, answer.text);
        }
      }
      await fixture.finish(
        projector,
        source === "live" ? answers.slice(-1) : [...items, ...answers],
      );

      const result = fixture.result(projector);
      const expected = answers.map((item) => item.text);
      expect(result.assistantTexts).toEqual(expected);
      expect(result.preparedTerminalReply).toEqual(
        revised
          ? terminalReply(expected.join("\n\n"))
          : { text: "", terminalReply: { disposition: "empty" } },
      );
    },
  );

  it.each([
    { delivery: "live", revised: true },
    { delivery: "live", revised: false },
    { delivery: "snapshot-only", revised: true },
    { delivery: "snapshot-only", revised: false },
  ])(
    "drops the draft a Stop hook sent back for revision ($delivery, revised: $revised)",
    async ({ delivery, revised }) => {
      const projector = await createProjector();
      const draft = finalItem("draft", "Long rejected draft.");
      const revisePrompt = {
        id: "revise",
        type: "hookPrompt",
        fragments: [{ text: "Rewrite the answer in one short sentence.", hookRunId: "stop-1" }],
      };
      const revision = finalItem("revision", "Short revision.");
      const items = revised ? [draft, revisePrompt, revision] : [draft, revisePrompt];
      if (delivery === "live") {
        await streamFinalAnswer(projector, "draft", draft.text);
        await fixture.start(projector, revisePrompt);
        await fixture.complete(projector, revisePrompt);
        if (revised) {
          await streamFinalAnswer(projector, "revision", revision.text);
        }
      }
      await fixture.finish(projector, items);

      const result = fixture.result(projector);
      const expected = revised ? [revision.text] : [];
      expect(result.assistantTexts).toEqual(expected);
      expect(result.preparedTerminalReply?.text).toBe(expected.join("\n\n"));
      expect(JSON.stringify(result.messagesSnapshot)).not.toContain(draft.text);
    },
  );

  it("keeps a partial answer identified only in the snapshot after a live Stop hook", async () => {
    const projector = await createProjector();
    const partial = fixture.message("partial", "First result.");
    const draft = finalItem("draft", "Rejected draft.");
    const hook = {
      type: "hookPrompt",
      id: "hook",
      fragments: [{ text: "Revise the answer.", hookRunId: "stop" }],
    };
    const revision = finalItem("revision", "Corrected result.");
    await fixture.complete(projector, partial);
    await streamFinalAnswer(projector, draft.id, draft.text);
    await fixture.complete(projector, hook);
    await streamFinalAnswer(projector, revision.id, revision.text);
    await fixture.finish(projector, [
      { ...partial, phase: "partial_answer" },
      draft,
      hook,
      revision,
    ]);

    expect(fixture.result(projector).preparedTerminalReply).toEqual(
      terminalReply(`${partial.text}\n\n${revision.text}`),
    );
    expect(projector.buildSteeringTranscriptPrefix()).toEqual([
      expect.objectContaining({ role: "assistant", content: fixture.text(partial.text) }),
      expect.objectContaining({ role: "assistant", content: fixture.text(revision.text) }),
    ]);
  });

  it("keeps both finals when no hook prompt separates them", async () => {
    const projector = await createProjector();
    await streamFinalAnswer(projector, "first", "First answer.");
    await streamFinalAnswer(projector, "second", "Second answer.");
    await fixture.finish(projector, [
      finalItem("first", "First answer."),
      finalItem("second", "Second answer."),
    ]);
    expect(fixture.result(projector).assistantTexts).toEqual(["First answer.", "Second answer."]);
  });

  it("retires rejected Stop hook draft occurrences with the revised answer", async () => {
    const { projector, onAgentEvent } = await fixture.observe();
    await streamFinalAnswer(projector, "draft", "Rejected draft.");
    await fixture.complete(projector, {
      type: "hookPrompt",
      id: "hook",
      fragments: [{ text: "Revise the answer.", hookRunId: "stop" }],
    });
    await streamFinalAnswer(projector, "answer", "Corrected answer.");
    await fixture.finish(projector, [finalItem("answer", "Corrected answer.")]);

    const result = fixture.result(projector);
    const occurrences = (itemId: string) =>
      fixture
        .events(onAgentEvent, "assistant")
        .filter((event) => event.data.itemId === itemId)
        .map((event) => event.data.occurrenceId);
    const lastAssistant = result.messagesSnapshot.findLast(
      (message) => message.role === "assistant",
    );
    expect(result.assistantTexts).toEqual(["Corrected answer."]);
    expect(lastAssistant && takeCodexAssistantItemIds(lastAssistant)).toEqual(
      expect.arrayContaining([...occurrences("draft"), ...occurrences("answer")]),
    );
    expect(occurrences("draft")).not.toHaveLength(0);
  });

  it.each([
    { drafts: 1, blank: false },
    { drafts: 2, blank: false },
    { drafts: 1, blank: true },
  ])(
    "clears $drafts rejected Stop hook draft previews without a usable answer (blank: $blank)",
    async ({ drafts, blank }) => {
      const { projector, onAgentEvent } = await fixture.observe();
      const items = [];
      for (let i = 1; i <= drafts; i++) {
        const id = `draft-${i}`;
        const hook = {
          type: "hookPrompt",
          id: `hook-${i}`,
          fragments: [{ text: "Revise the answer.", hookRunId: `stop-${i}` }],
        };
        await streamFinalAnswer(projector, id, `Rejected draft ${i}.`);
        await fixture.complete(projector, hook);
        items.push(finalItem(id, `Rejected draft ${i}.`), hook);
      }
      const streamed = fixture.events(onAgentEvent, "assistant").length;
      await fixture.finish(projector, blank ? [...items, finalItem("blank", "   ")] : items);

      const assistant = fixture.events(onAgentEvent, "assistant");
      const occurrence = (itemId: string) =>
        assistant.find((event) => event.data.itemId === itemId)?.data.occurrenceId;
      expect(fixture.result(projector).assistantTexts).toEqual([]);
      expect(assistant.slice(streamed).map((event) => event.data)).toEqual(
        items
          .filter((item) => item.type === "agentMessage")
          .map((item) => ({
            itemId: item.id,
            occurrenceId: occurrence(item.id),
            text: "",
            delta: "",
            replace: true,
            replaceable: true,
          })),
      );
    },
  );

  it.each(["live", "snapshot-only"])(
    "does not clear a rejected draft that the revision replaced (%s)",
    async (delivery) => {
      const { projector, onAgentEvent } = await fixture.observe();
      const hook = {
        type: "hookPrompt",
        id: "hook",
        fragments: [{ text: "Revise the answer.", hookRunId: "stop" }],
      };
      await streamFinalAnswer(projector, "draft", "Rejected draft.");
      await fixture.complete(projector, hook);
      if (delivery === "live") {
        await streamFinalAnswer(projector, "answer", "Corrected answer.");
      }
      const streamed = fixture.events(onAgentEvent, "assistant").length;
      await fixture.finish(projector, [
        finalItem("draft", "Rejected draft."),
        hook,
        finalItem("answer", "Corrected answer."),
      ]);

      expect(fixture.result(projector).assistantTexts).toEqual(["Corrected answer."]);
      expect(fixture.events(onAgentEvent, "assistant").slice(streamed)).toEqual([]);
    },
  );

  it("leaves an unfinished preview alone when no Stop hook rejected it", async () => {
    const { projector, onAgentEvent } = await fixture.observe();
    await fixture.start(projector, finalItem("preview", ""));
    await fixture.delta(projector, "Unfinished preview.", "preview");
    const streamed = fixture.events(onAgentEvent, "assistant").length;
    await fixture.finish(projector, []);

    expect(streamed).not.toBe(0);
    expect(fixture.events(onAgentEvent, "assistant").slice(streamed)).toEqual([]);
  });

  it("bounds combined terminal snapshots without truncating either delivered answer", async () => {
    const projector = await createProjector();
    const answer = "a".repeat(4_000);
    const coda = "b".repeat(200);
    await streamFinalAnswer(projector, "answer", answer);
    await streamFinalAnswer(projector, "coda", `NO_REPLY\n${coda}`);
    await fixture.finish(projector, [finalItem("coda", `NO_REPLY\n${coda}`)]);

    const result = fixture.result(projector);
    expect(result.assistantTexts).toEqual([answer, coda]);
    expect(result.preparedTerminalReply).toEqual({
      text: `${answer}\n\n${coda}`,
      terminalReply: {
        disposition: "visible",
        text: `${answer}\n\n${"b".repeat(93)}…`,
      },
    });
  });

  it("withholds split control text from native partial replies", async () => {
    const onPartialReply = vi.fn();
    const projector = await createProjector({ ...(await createParams()), onPartialReply });
    await fixture.start(projector, finalItem("answer", ""));
    await fixture.delta(projector, "NO_", "answer");
    await fixture.delta(projector, "REPLY", "answer");
    await fixture.complete(projector, finalItem("answer", "NO_REPLY"));
    expect(onPartialReply).not.toHaveBeenCalled();
  });

  it("streams the completed tail when final deltas stop short of the item text", async () => {
    const { projector, onAgentEvent, onPartialReply } = await fixture.observePartial();
    await fixture.start(projector, finalItem("final", ""));
    await fixture.delta(projector, "CODEX-STEER-48AB12A2581A45", "final");
    await fixture.complete(projector, finalItem("final", "CODEX-STEER-48AB12A2581A45AB"));

    const assistantEvents = fixture.events(onAgentEvent, "assistant");
    expect(assistantEvents.at(-1)?.data).toMatchObject({
      itemId: "final",
      text: "CODEX-STEER-48AB12A2581A45AB",
      delta: "AB",
    });
    expect(onPartialReply).toHaveBeenLastCalledWith({
      text: "CODEX-STEER-48AB12A2581A45AB",
      delta: "AB",
    });
  });

  it.each([
    [["X", "\n\n", "```text", "\n", "a b", "\n", "```", " ", "done", "\n"]],
    [["\n", "Hello"]],
    [[" ", "\n", "Hello", " ", "world"]],
  ])("streams whitespace-only deltas as append-only assistant text: %j", async (deltas) => {
    const { projector, onAgentEvent } = await fixture.observe();
    const answer = deltas.join("");
    await fixture.start(projector, finalItem("answer", ""));
    for (const value of deltas) {
      await fixture.delta(projector, value, "answer");
    }
    await fixture.complete(projector, finalItem("answer", answer));

    const assistantEvents = fixture.events(onAgentEvent, "assistant");
    expect(assistantEvents.map((event) => event.data.delta).join("")).toBe(answer);
    expect(assistantEvents.some((event) => event.data.replace)).toBe(false);
    expect(assistantEvents.at(-1)?.data.text).toBe(answer);
  });

  it.each(
    ["item", "raw", "turn"].flatMap((completion) =>
      ["Final", "NO_REPLY"].map((text) => ({ completion, text })),
    ),
  )(
    "replaces a streamed draft with authoritative $completion text $text",
    async ({ completion, text }) => {
      const { projector, onAgentEvent } = await fixture.observe();
      await fixture.start(projector, finalItem("answer", ""));
      await fixture.delta(projector, "Draft", "answer");
      if (completion === "item") {
        await fixture.complete(projector, finalItem("answer", text));
      } else if (completion === "raw") {
        await fixture.rawAssistant(projector, text, { id: "answer", phase: "final_answer" });
      }
      await fixture.finish(projector, [finalItem("answer", text)]);

      const candidates = fixture.events(onAgentEvent, "item", "answer_candidate").map((event) => ({
        status: event.data.status,
        text: event.data.progressText,
      }));
      expect(candidates).toEqual(
        text === "NO_REPLY"
          ? [
              { status: "candidate", text: "Draft" },
              { status: "superseded", text: "Draft" },
            ]
          : [
              { status: "candidate", text: "Draft" },
              ...(completion === "item" ? [{ status: "candidate", text: "Final" }] : []),
              { status: "selected", text: "Final" },
            ],
      );
      const result = fixture.result(projector);
      expect(result.assistantTexts).toEqual(text === "NO_REPLY" ? [] : ["Final"]);
      expect(result.preparedTerminalReply).toEqual(
        terminalReply(text === "NO_REPLY" ? "" : "Final"),
      );
      expect(result.lastAssistant?.content).toEqual(fixture.text(text));
    },
  );

  it("keeps distinct completed same-text finals and raw-only completion", async () => {
    const projector = await createProjector();
    for (const id of ["completed-1", "completed-2"]) {
      await fixture.complete(projector, finalItem(id, "Repeated intentionally"));
    }
    await fixture.rawAssistant(projector, "Raw completion", {
      id: "raw-only",
      phase: "final_answer",
    });
    await fixture.finish(projector);
    expect(fixture.result(projector).assistantTexts).toEqual([
      "Repeated intentionally",
      "Repeated intentionally",
      "Raw completion",
    ]);
  });

  it("retires the streamed candidate when only the terminal snapshot supplies its replacement", async () => {
    const { projector, onAgentEvent } = await fixture.observe();
    await fixture.start(projector, finalItem("preview", ""));
    await fixture.delta(projector, "Preview answer", "preview");
    await fixture.finish(projector, [finalItem("completed", "Final answer")]);

    expect(
      fixture.events(onAgentEvent, "item", "answer_candidate").map((event) => event.data),
    ).toEqual([
      candidate("preview", "candidate", "Preview answer"),
      candidate("preview", "superseded", "Preview answer"),
      candidate("completed", "selected", "Final answer"),
    ]);
    expect(fixture.result(projector).assistantTexts).toEqual(["Final answer"]);
  });

  it("projects assistant deltas and usage into embedded attempt results", async () => {
    const onAssistantMessageStart = vi.fn();
    const onPartialReply = vi.fn();
    const onAgentEvent = vi.fn();
    const projector = await createProjector({
      ...(await createParams()),
      onAssistantMessageStart,
      onPartialReply,
      onAgentEvent,
    });

    await fixture.start(projector, finalItem("msg-1", ""));
    await fixture.delta(projector, "hel");
    await fixture.delta(projector, "lo");
    await fixture.notify(projector, "rawResponse/completed", {
      responseId: "response-1",
      usage: {
        totalTokens: 12,
        inputTokens: 5,
        cachedInputTokens: 2,
        cacheWriteInputTokens: 1,
        outputTokens: 7,
        reasoningOutputTokens: 3,
      },
    });
    await fixture.finish(projector, [fixture.message("msg-1", "hello")]);

    const result = fixture.result(projector);

    expect(onAssistantMessageStart).toHaveBeenCalledTimes(1);
    expect(onPartialReply.mock.calls.map((call) => call[0])).toEqual([
      { text: "hel", delta: "hel" },
      { text: "hello", delta: "lo" },
    ]);
    expect(fixture.events(onAgentEvent, "assistant")).toEqual([
      assistantEvent("msg-1", "hel"),
      assistantEvent("msg-1", "hello", "lo", "hel"),
    ]);
    expect(result.assistantTexts).toEqual(["hello"]);
    expect(result.messagesSnapshot.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(result.lastAssistant?.content).toEqual(fixture.text("hello"));
    expect(result.currentAttemptAssistant?.content).toEqual(fixture.text("hello"));
    for (const usage of [result.attemptUsage, result.lastAssistant?.usage]) {
      expectUsageFields(usage, { input: 2, output: 7, cacheRead: 2, cacheWrite: 1, total: 12 });
      expect(usage?.contextUsage).toEqual({ state: "available", promptTokens: 5, totalTokens: 12 });
    }
    expect(result.attemptUsage?.reasoningTokens).toBe(3);
    expect(normalizeUsage(result.lastAssistant?.usage)?.reasoningTokens).toBe(3);
    expect(normalizeUsage(result.currentAttemptAssistant?.usage)?.reasoningTokens).toBe(3);
    expect(result.replayMetadata.replaySafe).toBe(true);
  });

  it("projects a current-turn model reroute onto the terminal assistant", async () => {
    const { projector, onAgentEvent } = await fixture.observe();
    await fixture.notify(projector, "model/rerouted", {
      fromModel: "gpt-5.4-codex",
      toModel: "gpt-5.4-codex-mini",
      reason: "highRiskCyberActivity",
    });
    await fixture.finish(projector, [fixture.message("msg-rerouted", "done")]);

    const result = fixture.result(projector);

    expect(result.currentAttemptAssistant?.responseModel).toBe("gpt-5.4-codex-mini");
    expect(result.lastAssistant?.responseModel).toBe("gpt-5.4-codex-mini");
    expect(result).toMatchObject({
      terminalTurnId: "turn-1",
    });
    expect(onAgentEvent).toHaveBeenCalledWith({
      stream: "fallback",
      data: {
        fromModel: "gpt-5.4-codex",
        toModel: "gpt-5.4-codex-mini",
        reason: "highRiskCyberActivity",
      },
    });
    expect(onAgentEvent).toHaveBeenCalledWith({
      stream: "notice",
      data: {
        phase: "provider_policy",
        category: "cyber",
        state: "fallback",
        provider: "openai",
        model: "gpt-5.4-codex",
        fallbackModel: "gpt-5.4-codex-mini",
      },
    });
  });

  it.each(["Second candidate", "NO_REPLY"])("selects the post-tool final %s", async (answer) => {
    const { projector, onAgentEvent } = await fixture.observe();

    await streamFinalAnswer(projector, "answer-1", "First candidate");

    const lateTool = createNativeCommandItem({
      id: "late-tool",
      command: "/bin/bash -lc 'printf late'",
      aggregatedOutput: "late",
      durationMs: 1,
    });
    await fixture.start(projector, {
      ...lateTool,
      status: "inProgress",
      aggregatedOutput: null,
      exitCode: null,
    });
    await fixture.complete(projector, lateTool);

    await streamFinalAnswer(projector, "answer-2", answer);
    await fixture.finish(projector, [finalItem("answer-2", answer)]);

    if (answer !== "NO_REPLY") {
      expect(
        fixture.events(onAgentEvent, "item", "answer_candidate").map((event) => event.data),
      ).toEqual([
        candidate("answer-1", "candidate", "First candidate", true),
        candidate("answer-1", "superseded", "First candidate", true),
        candidate("answer-2", "candidate", answer, true),
        candidate("answer-2", "selected", answer, true),
      ]);
    }

    const result = fixture.result(projector);
    expect(result.assistantTexts).toEqual(answer === "NO_REPLY" ? [] : [answer]);
    expect(
      result.messagesSnapshot.flatMap((message) =>
        message.role === "assistant" ? message.content : [],
      ),
    ).toEqual([
      ...fixture.text("First candidate"),
      expect.objectContaining({ type: "toolCall", id: "late-tool" }),
      ...fixture.text(answer),
    ]);
    if (answer === "NO_REPLY") {
      expect(result.preparedTerminalReply?.terminalReply).toEqual({ disposition: "silent" });
    } else {
      expect(JSON.stringify(result.messagesSnapshot)).not.toContain("answer_candidate");
    }
  });

  it.each([false, true])(
    "retains stable partial answers before the final answer (native handoff: %s)",
    async (handoff) => {
      const { projector, onAgentEvent, onPartialReply } = await fixture.observePartial();
      const partial = fixture.message("partial", "The first result is ready.", "partial_answer");
      const final = finalItem("final", "The second result is ready.");
      await fixture.start(projector, { ...partial, text: "" });
      await fixture.delta(projector, partial.text, partial.id);
      await fixture.complete(projector, partial);
      if (handoff) {
        const work = { type: "sleep", id: "work", durationMs: 1 };
        await fixture.start(projector, work);
        await fixture.complete(projector, work);
      }
      await streamFinalAnswer(projector, final.id, final.text);
      await fixture.finish(projector, [final]);

      const result = fixture.result(projector);
      const answer = `${partial.text}\n\n${final.text}`;
      expect(result.assistantTexts).toEqual([partial.text, final.text]);
      expect(result.preparedTerminalReply).toEqual(terminalReply(answer));
      expect(result.lastAssistant?.content).toEqual(fixture.text(answer));
      expect(
        result.messagesSnapshot.flatMap((message) =>
          message.role === "assistant" ? [message.content] : [],
        ),
      ).toEqual(
        (handoff ? [partial.text, final.text] : [answer]).map((text) => fixture.text(text)),
      );
      expect(fixture.events(onAgentEvent, "assistant")).toEqual([
        assistantEvent(partial.id, partial.text),
        assistantEvent(final.id, final.text),
      ]);
      expect(
        fixture.events(onAgentEvent, "item", "answer_candidate").map((event) => event.data.itemId),
      ).toEqual([final.id, final.id]);
      expect(onPartialReply.mock.calls.map(([reply]) => reply.text)).toEqual([
        partial.text,
        final.text,
      ]);
    },
  );

  it("keeps an earlier final answer when a later coda arrives with no tool work between them", async () => {
    const { projector, onAgentEvent } = await fixture.observe();
    const summary = "Read-only; inspected actual diffs, no mutations: - #122457 — Copies";
    const coda = "The summary above already incorporates the final review results.";

    await streamFinalAnswer(projector, "answer-1", summary);
    await streamFinalAnswer(projector, "answer-2", coda);
    await fixture.finish(projector, [finalItem("answer-2", coda)]);

    const result = fixture.result(projector);
    const snapshot = JSON.stringify(result.messagesSnapshot);

    expect(fixture.events(onAgentEvent, "assistant")).toEqual([
      assistantEvent("answer-1", summary),
      assistantEvent("answer-2", coda),
    ]);
    expect(result.assistantTexts).toEqual([summary, coda]);
    expect(result.lastAssistant?.content).toEqual(fixture.text(`${summary}\n\n${coda}`));
    expect(snapshot).toContain(summary);
    expect(snapshot).toContain(coda);
  });

  it.each(["Later final", "NO_REPLY"])(
    "selects %s after an unphased replacement",
    async (answer) => {
      const { projector, onAgentEvent } = await fixture.observe();

      await streamFinalAnswer(projector, "answer-1", "First candidate");
      await fixture.delta(projector, "Replacement draft", "answer-2");
      await streamFinalAnswer(projector, "answer-3", answer);
      await fixture.finish(projector, [finalItem("answer-3", answer)]);

      if (answer !== "NO_REPLY") {
        expect(
          fixture
            .events(onAgentEvent, "assistant")
            .map((event) => [event.data.itemId, event.data.replace]),
        ).toEqual([
          ["answer-1", undefined],
          ["answer-2", true],
          ["answer-3", true],
        ]);
      }
      const result = fixture.result(projector);
      expect(result.assistantTexts).toEqual(answer === "NO_REPLY" ? [] : [answer]);
      expect(JSON.stringify(result.messagesSnapshot)).not.toContain("First candidate");
      if (answer !== "NO_REPLY") {
        expect(JSON.stringify(result.messagesSnapshot)).not.toContain("Replacement draft");
      } else {
        expect(result.preparedTerminalReply).toEqual(terminalReply(""));
        expect(result.lastAssistant?.content).toEqual(fixture.text("NO_REPLY"));
      }
    },
  );

  it("omits a silent completed answer from the steering transcript boundary", async () => {
    const projector = await createProjector();

    await fixture.complete(projector, finalItem("silent-before-steer", "NO_REPLY"));

    expect(saveAnswersForSteer(projector)).toEqual([]);
  });

  it("retains literal control-looking text at a steering boundary", async () => {
    const text = "NO_REPLY\nNO_REPLY";
    const projector = await createProjector();
    await streamFinalAnswer(projector, "before-steer", text);
    expect(saveAnswersForSteer(projector)).toEqual([
      expect.objectContaining({ content: fixture.text(text) }),
    ]);
  });

  it("keeps a pre-sleep final in the chat but not in the reply", async () => {
    const projector = await createProjector();
    const sleepItem = { type: "sleep", id: "sleep-1", durationMs: 250 };

    await streamFinalAnswer(projector, "answer-1", "First candidate");
    await fixture.start(projector, sleepItem);
    await fixture.complete(projector, sleepItem);
    await streamFinalAnswer(projector, "answer-2", "After sleep");
    await fixture.finish(projector, [finalItem("answer-2", "After sleep")]);

    const result = fixture.result(projector);
    expect(result.assistantTexts).toEqual(["After sleep"]);
    expect(
      result.messagesSnapshot.flatMap((message) =>
        message.role === "assistant" ? [message.content] : [],
      ),
    ).toEqual([fixture.text("First candidate"), fixture.text("After sleep")]);
  });

  it("keeps a final answer that arrives while an earlier native tool is still active", async () => {
    const projector = await createProjector();

    await fixture.start(projector, {
      type: "imageGeneration",
      id: "ig_1",
      status: "inProgress",
    });
    await streamFinalAnswer(projector, "answer-1", "Done.");
    await fixture.complete(projector, {
      type: "imageGeneration",
      id: "ig_1",
      status: "completed",
    });
    await fixture.finish(projector, [finalItem("answer-1", "Done.")]);

    expect(fixture.result(projector).assistantTexts).toEqual(["Done."]);
  });

  it("suppresses mirrored user prompt when the inbound message was already persisted", async () => {
    const params = await createParams();
    const projector = await createProjector({
      ...params,
      suppressNextUserMessagePersistence: true,
    });
    await fixture.finish(projector, [fixture.message("msg-1", "retry result")]);

    const result = fixture.result(projector);

    expect(result.messagesSnapshot.map((message) => message.role)).toEqual(["assistant"]);
    expect(JSON.stringify(result.messagesSnapshot)).not.toContain(params.prompt);
  });

  it("preserves upstream text and sender metadata on the mirrored user prompt", async () => {
    const params = await createParams();
    const projector = await createProjector(
      {
        ...params,
        messageChannel: "discord",
        messageProvider: "discord-voice",
        senderId: "user-123",
        senderName: "Test User",
        senderUsername: "testuser",
        inputProvenance: {
          kind: "external_user",
          sourceChannel: "discord",
        },
      },
      { upstreamUserText: "decorated upstream prompt" },
    );

    const result = fixture.result(projector);

    const userMessage = requireRecord(result.messagesSnapshot[0], "user message");
    expect(userMessage).toMatchObject({
      __openclaw: { upstreamUserText: "decorated upstream prompt" },
      role: "user",
      content: "hello",
      sourceChannel: "discord",
      senderId: "user-123",
      senderName: "Test User",
      senderUsername: "testuser",
      senderLabel: "Test User (user-123)",
    });
    expect(userMessage.provenance).toEqual({ kind: "external_user", sourceChannel: "discord" });
  });
});
