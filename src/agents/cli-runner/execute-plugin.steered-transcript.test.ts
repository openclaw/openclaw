import { assert, expect, it, vi } from "vitest";
import { bindMessageInjectionAdmission } from "../../auto-reply/reply/message-injection-authority.js";
import type { CliBackendMessageInjection } from "../../plugins/cli-backend.types.js";
import { createClaudeParser, joinJsonlFrames } from "../cli-output.test-helpers.js";
import { createCliEventHandlers } from "./execute-events.js";
import { buildContext, buildToolTracking } from "./execute-events.tool-result-args.test-support.js";
import { createSteeredCliMessageInjection } from "./execute-plugin.steered-transcript.js";

it.each([true, false])("keeps private steering context on admission (hook=%s)", async (hook) => {
  const order: string[] = [];
  let date = hook ? "Thursday" : "Friday";
  const consumeForSubmission = vi.fn(() => ({ text: date }));
  const injection = createSteeredCliMessageInjection({
    getInjection: () => ({
      isAvailable: () => true,
      queueMessage: async (_text, withCurrent, options) => {
        const context = options?.promptContext;
        await withCurrent(() => {
          expect(context?.prependContext).toContain("Friday");
          expect(context?.appendContext).toBe(hook ? "hook edit" : undefined);
          expect(options?.promptContext).toBe(context);
          order.push("native-submit");
        });
      },
    }),
    signal: new AbortController().signal,
    context: {
      params: { cwd: process.cwd(), workspaceDir: process.cwd() },
      backendResolved: { id: "claude-cli" },
      beforeModelRequest: hook
        ? async (request) => {
            order.push("hook");
            return { ...request, appendContext: "hook edit" };
          }
        : undefined,
    },
    onInputSubmitted: vi.fn(() => order.push("input-submitted")),
  });
  const prepareCurrent = async () => {
    date = "Friday";
  };
  bindMessageInjectionAdmission(prepareCurrent, async (submit) => {
    order.push("admission");
    await prepareCurrent();
    return submit();
  });
  await injection.queueMessageAsync!(
    "follow-up",
    { currentInboundContext: { text: "Thursday", consumeForSubmission } },
    { assertCurrent() {}, compatAssertCurrent() {}, prepareCurrent },
    "source-bound",
  );
  expect(consumeForSubmission).toHaveBeenCalledOnce();
  expect(order).toEqual([
    ...(hook ? ["hook"] : []),
    "admission",
    "native-submit",
    "input-submitted",
  ]);
});

function replyFixture(queueMessage: CliBackendMessageInjection["queueMessage"]) {
  const execution = new AbortController();
  const context = buildContext("steered-reply");
  context.backendResolved.textTransforms = { output: [{ from: /MARKER/g, to: "forty-two" }] };
  const handlers = createCliEventHandlers({
    context,
    toolTracking: buildToolTracking(),
    getRunState: () => ({ failed: false, error: undefined }),
  });
  const parser = createClaudeParser({
    onAssistantDelta: handlers.emitCliAssistantDelta,
    onCompletedReply: handlers.emitCliCompletedReply,
    onNativeCompletedReply: handlers.steeredReplies.observe,
  });
  const injection = createSteeredCliMessageInjection({
    getInjection: () => ({ isAvailable: () => true, queueMessage }),
    signal: execution.signal,
    context,
    steeredReplies: handlers.steeredReplies,
  });
  const push = (fields: Record<string, unknown>) => parser.push(joinJsonlFrames(fields, ""));
  const complete = (fields: Record<string, unknown> = {}) =>
    push({
      type: "result",
      subtype: "success",
      is_error: false,
      session_id: "native-session",
      result: "<final>MARKER</final>",
      user_message_uuid: "original",
      user_message_uuids: ["original", "steered"],
      openclaw_interim_result: true,
      ...fields,
    });
  return { execution, parser, injection, push, complete };
}

it.each([true, false])(
  "binds only the native input's completed result (early=%s)",
  async (early) => {
    const fixture = replyFixture(async (_text, withCurrent) => {
      await withCurrent(() => {});
      if (early) {
        fixture.complete();
      }
      return { cliSessionId: "native-session", externalId: "steered" };
    });
    const onNativeInputCommitted = vi.fn();
    const queued = await fixture.injection.queueMessage(
      "middle question",
      { waitForReply: true, onNativeInputCommitted },
      () => {},
      "source-bound",
    );
    assert(queued?.reply);
    if (!early) {
      let settled = false;
      void queued.reply.then(() => {
        settled = true;
      });
      fixture.push({
        type: "assistant",
        session_id: "native-session",
        user_message_uuid: "steered",
        message: { id: "draft", content: [{ type: "text", text: "Not a result." }] },
      });
      fixture.complete({ session_id: "other-session" });
      fixture.complete({ user_message_uuid: "other-input", user_message_uuids: ["other-input"] });
      await Promise.resolve();
      expect(settled).toBe(false);
      fixture.complete();
    }
    expect((await queued.reply).text).toBe("forty-two");
    expect(onNativeInputCommitted).not.toHaveBeenCalled();
    fixture.complete({
      result: "Original final.",
      user_message_uuid: "original",
      user_message_uuids: ["original"],
      openclaw_interim_result: false,
    });
    fixture.parser.finish();
    expect(fixture.parser.getOutput()?.rawFinalText).toBe("Original final.");
    expect(fixture.parser.hasTerminalResult()).toBe(true);
    fixture.execution.abort();
    expect((await queued.reply).text).toBe("forty-two");
  },
);

it.each(["source", "execution"] as const)(
  "rejects unresolved replies on %s cancellation",
  async (owner) => {
    const source = new AbortController();
    const fixture = replyFixture(async (_text, withCurrent) => {
      await withCurrent(() => {});
      return { cliSessionId: "native-session", externalId: "steered" };
    });
    const queued = await fixture.injection.queueMessage(
      "middle question",
      { waitForReply: true, abortSignal: source.signal },
      () => {},
      "source-bound",
    );
    assert(queued?.reply);
    const rejected = expect(queued.reply).rejects.toThrow(
      owner === "source" ? "cancelled by its source" : "execution ended",
    );
    (owner === "source" ? source : fixture.execution).abort();
    fixture.complete();
    await rejected;
    fixture.execution.abort();
  },
);

it("rejects missing native identity without changing generic steering acceptance", async () => {
  const fixture = replyFixture(async (_text, withCurrent) => {
    await withCurrent(() => {});
    fixture.complete();
  });
  const queued = await fixture.injection.queueMessage(
    "middle question",
    { waitForReply: true },
    () => {},
    "source-bound",
  );
  assert(queued?.reply);
  await expect(queued.reply).rejects.toThrow("did not provide native identity");
  expect(
    await fixture.injection.queueMessage("ordinary input", {}, () => {}, "source-bound"),
  ).toBeUndefined();
  fixture.execution.abort();
});

it("does not borrow an uncorrelated or failed result before execution ends", async () => {
  const fixture = replyFixture(async (_text, withCurrent) => {
    await withCurrent(() => {});
    return { cliSessionId: "native-session", externalId: "steered" };
  });
  const queued = await fixture.injection.queueMessage(
    "middle question",
    { waitForReply: true },
    () => {},
    "source-bound",
  );
  assert(queued?.reply);
  fixture.complete({ user_message_uuid: undefined, user_message_uuids: undefined });
  fixture.complete({ subtype: "error_during_execution", is_error: true, result: "Failed reply." });
  const rejected = expect(queued.reply).rejects.toThrow("execution ended");
  fixture.execution.abort();
  await rejected;
});

it("accepts singular identity on a terminal result without consuming the original output", async () => {
  const fixture = replyFixture(async (_text, withCurrent) => {
    await withCurrent(() => {});
    return { cliSessionId: "native-session", externalId: "steered" };
  });
  const queued = await fixture.injection.queueMessage(
    "middle question",
    { waitForReply: true },
    () => {},
    "source-bound",
  );
  assert(queued?.reply);
  fixture.complete({
    user_message_uuid: "steered",
    user_message_uuids: undefined,
    openclaw_interim_result: false,
  });
  expect(await queued.reply).toMatchObject({ text: "forty-two", terminal: true });
  expect(fixture.parser.getOutput()?.text).toBe("<final>MARKER</final>");
  expect(fixture.parser.hasTerminalResult()).toBe(true);
  fixture.execution.abort();
});
