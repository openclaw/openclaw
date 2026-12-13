import type { AgentMessage } from "openclaw/plugin-sdk/agent-harness-runtime";
import { createNativeCommandItem } from "./event-projector-command.test-support.js";
import { finalMessage as finalItem } from "./event-projector.compact.test-support.js";
import * as fixture from "./event-projector.compact.test-support.js";
import {
  describe,
  expect,
  it,
  registerCodexEventProjectorTestLifecycle,
} from "./event-projector.test-harness.js";
import { readMirrorIdentity } from "./upstream-prompt-provenance.js";

registerCodexEventProjectorTestLifecycle();

type Observed = Awaited<ReturnType<typeof fixture.observe>>;

// A steer commits the visible prefix before turn/steer reaches Codex. Bytes
// Codex streams in that window are not durable until the steer's outcome is known.
async function steerMidAnswer(observed: Observed, itemId: string) {
  const { projector } = observed;
  await fixture.start(projector, finalItem(itemId, ""));
  await fixture.delta(projector, "Committed before the steer.", itemId);
  const prefix = projector.buildSteeringTranscriptPrefix() as AgentMessage[];
  for (const message of prefix) {
    const identity = readMirrorIdentity(message);
    if (identity) {
      projector.markSteeringTranscriptMessagePersisted(identity);
    }
  }
}

const streamedText = (observed: Observed) =>
  observed
    .events("assistant")
    .map((data) => `${data.delta ?? ""}`)
    .join("");

const userMessage = (id: string) => ({
  type: "userMessage",
  id,
  content: [{ type: "text", text: "steer" }],
});

describe("Codex steering: bytes streamed while a steer is being submitted", () => {
  it("never shows bytes of an answer Codex abandons for the steer", async () => {
    const observed = await fixture.observe();
    await steerMidAnswer(observed, "answer");
    // In flight when the prefix was captured; Codex then aborts this item.
    await fixture.delta(observed.projector, " orphan tail", "answer");
    await fixture.start(observed.projector, userMessage("steer-1"));
    await fixture.complete(observed.projector, userMessage("steer-1"));
    const tool = createNativeCommandItem({ id: "after-steer", aggregatedOutput: "ok" });
    await fixture.start(observed.projector, tool);
    await fixture.complete(observed.projector, tool);
    await fixture.start(observed.projector, finalItem("reply", ""));
    await fixture.delta(observed.projector, "Reply to the steer.", "reply");
    await fixture.complete(observed.projector, finalItem("reply", "Reply to the steer."));
    await fixture.finish(observed.projector, [finalItem("reply", "Reply to the steer.")]);

    expect(streamedText(observed)).not.toContain("orphan tail");
    expect(
      observed
        .events("item")
        // Only live candidates are projected to chat; "superseded" retracts one.
        .filter((data) => data.kind === "answer_candidate" && data.status === "candidate")
        .some((data) => `${data.progressText}`.includes("orphan tail")),
    ).toBe(false);
    expect(fixture.result(observed.projector).assistantTexts).toEqual(["Reply to the steer."]);
  });

  it("streams the held bytes once Codex continues the same answer after consuming the steer", async () => {
    const observed = await fixture.observe();
    await steerMidAnswer(observed, "answer");
    await fixture.delta(observed.projector, " held", "answer");
    await fixture.start(observed.projector, userMessage("steer-1"));
    await fixture.delta(observed.projector, " and continued.", "answer");

    expect(streamedText(observed)).toBe("Committed before the steer. held and continued.");
  });

  it("keeps a held tail that the answer's own completion makes durable", async () => {
    const observed = await fixture.observe();
    await steerMidAnswer(observed, "answer");
    await fixture.delta(observed.projector, " Split tail.", "answer");
    const completed = finalItem("answer", "Committed before the steer. Split tail.");
    await fixture.complete(observed.projector, completed);
    await fixture.finish(observed.projector, [completed]);

    expect(streamedText(observed)).not.toContain("Split tail");
    expect(fixture.result(observed.projector).assistantTexts).toEqual([" Split tail."]);
  });
});

describe("Codex steering: an answer abandoned for steering guidance", () => {
  it("leaves the live stream when Codex consumes the steer", async () => {
    const observed = await fixture.observe();
    await fixture.start(observed.projector, finalItem("answer", ""));
    await fixture.delta(observed.projector, "Partial answer Codex abandons", "answer");
    await fixture.start(observed.projector, userMessage("guidance"));
    await fixture.start(observed.projector, finalItem("reply", ""));
    await fixture.delta(observed.projector, "New answer.", "reply");
    await fixture.complete(observed.projector, finalItem("reply", "New answer."));
    await fixture.finish(observed.projector, [finalItem("reply", "New answer.")]);

    expect(
      observed
        .events("assistant")
        .map(({ itemId, text, delta, replace }) => ({ itemId, text, delta, replace })),
    ).toEqual([
      {
        itemId: "answer",
        text: "Partial answer Codex abandons",
        delta: "Partial answer Codex abandons",
        replace: undefined,
      },
      { itemId: "answer", text: "", delta: "", replace: true },
      { itemId: "reply", text: "New answer.", delta: "New answer.", replace: undefined },
    ]);
    expect(fixture.result(observed.projector).assistantTexts).toEqual(["New answer."]);
  });

  it("re-sends the whole answer if Codex continues it after the steer", async () => {
    const observed = await fixture.observe();
    await fixture.start(observed.projector, finalItem("answer", ""));
    await fixture.delta(observed.projector, "Kept", "answer");
    await fixture.start(observed.projector, userMessage("guidance"));
    await fixture.delta(observed.projector, " going.", "answer");
    expect(observed.events("assistant").at(-1)).toMatchObject({
      itemId: "answer",
      text: "Kept going.",
      delta: "",
      replace: true,
    });
  });

  it("does not touch completed answers or committed prefixes", async () => {
    const observed = await fixture.observe();
    await fixture.start(observed.projector, finalItem("done", ""));
    await fixture.delta(observed.projector, "Done.", "done");
    await fixture.complete(observed.projector, finalItem("done", "Done."));
    await steerMidAnswer(observed, "cut");
    await fixture.start(observed.projector, userMessage("steer"));
    expect(
      observed.events("assistant").some((data) => data.replace === true && data.text === ""),
    ).toBe(false);
  });
});
