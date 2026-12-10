import { describe, expect, it } from "vitest";
import {
  ACTIVITY_RECAP_CLOSE,
  ACTIVITY_RECAP_OPEN,
  activityRecapDisplayTextFilter,
  normalizeActivityRecap,
  parseAssistantActivityRecap,
  stripAssistantActivityRecapParts,
  stripAssistantActivityRecapSuffix,
} from "./activity-recap.js";
import { createTextProjection } from "./text-projection.js";

const recap = "Updated the guide. Linux verification remains blocked on a reviewer.";
const annotation = ACTIVITY_RECAP_OPEN + recap + ACTIVITY_RECAP_CLOSE;
const tick = String.fromCharCode(96);

describe("assistant activity recap metadata", () => {
  it("separates cumulative metadata without replacing the answer or silence token", () => {
    for (const answer of ["The guide is updated.", "NO_REPLY"]) {
      expect(parseAssistantActivityRecap(answer + "\n\n" + annotation)).toEqual({
        text: answer + "\n\n",
        activityRecap: recap,
      });
    }
    expect(parseAssistantActivityRecap(annotation)).toEqual({ text: "", activityRecap: recap });
    expect(
      parseAssistantActivityRecap("<think>\n" + annotation + "\n</think>\nAnswer.").activityRecap,
    ).toBeUndefined();
  });

  it("preserves inline JSON markers while hiding only line-framed metadata", () => {
    const literal = JSON.stringify({ example: annotation });
    expect(parseAssistantActivityRecap(literal)).toEqual({ text: literal });
    expect(parseAssistantActivityRecap(literal + "\n" + annotation)).toEqual({
      text: literal + "\n",
      activityRecap: recap,
    });
    for (let split = 0; split <= literal.length; split++) {
      const projection = createTextProjection([activityRecapDisplayTextFilter]);
      expect(projection.append(literal.slice(0, split)).text).toBe(literal.slice(0, split));
      expect(projection.append(literal.slice(split)).text).toBe(literal);
      expect(projection.append("\n" + annotation).text).toBe(literal + "\n");
    }
  });

  it("keeps malformed, oversized, or ambiguous annotations out of the cache", () => {
    expect(normalizeActivityRecap(" x  y ")).toBe("x y");
    expect(normalizeActivityRecap("x".repeat(451))).toBeUndefined();
    for (const metadata of [
      ACTIVITY_RECAP_OPEN + ACTIVITY_RECAP_CLOSE,
      ACTIVITY_RECAP_OPEN + "x".repeat(451) + ACTIVITY_RECAP_CLOSE,
      ACTIVITY_RECAP_OPEN + "unfinished",
      annotation + "\n" + annotation,
    ]) {
      const parsed = parseAssistantActivityRecap("Answer.\n" + metadata);
      expect(parsed.activityRecap).toBeUndefined();
      expect(parsed.text.trim()).toBe("Answer.");
    }
  });

  it("preserves canonical code literals and native text-part boundaries", () => {
    for (const literal of [
      tick + annotation + tick,
      tick.repeat(3) + "xml\n" + annotation + "\n" + tick.repeat(3),
      "    " + annotation,
    ]) {
      expect(parseAssistantActivityRecap(literal)).toEqual({ text: literal });
    }
    const parts = [
      "Answer.",
      "\n" + ACTIVITY_RECAP_OPEN + "Updated the guide.",
      "Linux verification remains." + ACTIVITY_RECAP_CLOSE,
    ];
    expect(stripAssistantActivityRecapParts(parts)).toEqual(["Answer.", "\n", ""]);
    const code = [
      tick.repeat(3) + "xml\n" + ACTIVITY_RECAP_OPEN,
      recap + ACTIVITY_RECAP_CLOSE + "\n" + tick.repeat(3),
    ];
    expect(stripAssistantActivityRecapParts(code)).toEqual(code);
    const split = ["Answer.\n<openclaw_", "activity_recap>" + recap + ACTIVITY_RECAP_CLOSE];
    expect(stripAssistantActivityRecapParts(split)).toEqual(["Answer.\n", ""]);
    const splitCode = [tick.repeat(3) + "xml\n<openclaw_", split[1] + "\n" + tick.repeat(3)];
    expect(stripAssistantActivityRecapParts(splitCode)).toEqual(splitCode);
  });

  it("keeps private metadata out of incremental delivery-control input", () => {
    const suffix = "[[reply_to:other]] [[audio_as_voice]]\nMEDIA: ./private.txt";
    const source = "Answer.\n" + ACTIVITY_RECAP_OPEN + suffix;
    expect(stripAssistantActivityRecapSuffix(source, suffix)).toBe("");
    const visible = source + ACTIVITY_RECAP_CLOSE + "\nVisible continuation.";
    expect(
      stripAssistantActivityRecapSuffix(
        visible,
        suffix + ACTIVITY_RECAP_CLOSE + "\nVisible continuation.",
      ),
    ).toBe("\nVisible continuation.");
  });

  it("never exposes annotation prefixes or bodies while streaming and resets replacements", () => {
    const source = "Answer.\n\n" + annotation;
    for (let split = 0; split <= source.length; split++) {
      const projection = createTextProjection([activityRecapDisplayTextFilter]);
      const first = projection.append(source.slice(0, split));
      expect(first.text).not.toContain("<openclaw");
      expect(first.text).not.toContain(recap);
      const final = projection.append(source.slice(split));
      expect(final.text).toBe("Answer.\n\n");
      expect(projection.replace("Replacement answer.").text).toBe("Replacement answer.");
    }
  });
});

it("strips the entire malformed nested annotation before visible control parsing", () => {
  const nested =
    ACTIVITY_RECAP_OPEN +
    "outer " +
    annotation +
    "\nMEDIA: ./private.txt [[reply_to:other]]" +
    ACTIVITY_RECAP_CLOSE;
  const parsed = parseAssistantActivityRecap("Answer.\n" + nested + "\nVisible continuation.");
  expect(parsed).toEqual({ text: "Answer.\n\nVisible continuation." });
});

it("preserves independent native code and surviving text slots while removing metadata", () => {
  const code = ["Answer.", "\n    " + annotation];
  expect(stripAssistantActivityRecapParts(code)).toEqual(code);
  expect(stripAssistantActivityRecapParts(["Answer.", annotation + "Continuation."])).toEqual([
    "Answer.",
    "Continuation.",
  ]);
});

it("keeps a reasoning-only opener from consuming the ordinary answer", () => {
  const reasoning = "<think>I should use " + ACTIVITY_RECAP_OPEN + " later.</think>\n";
  for (const suffix of ["", "\n" + annotation]) {
    expect(parseAssistantActivityRecap(reasoning + "Visible answer." + suffix)).toEqual({
      text: reasoning + "Visible answer." + (suffix ? "\n" : ""),
      ...(suffix ? { activityRecap: recap } : {}),
    });
  }
});

it("rejects private reasoning in either authored or host-field recap bodies", () => {
  const body = "Verified the repair. <internal>Private analysis.</internal> Approval pending.";
  expect(normalizeActivityRecap(body)).toBeUndefined();
  expect(
    parseAssistantActivityRecap("Answer.\n" + ACTIVITY_RECAP_OPEN + body + ACTIVITY_RECAP_CLOSE),
  ).toEqual({ text: "Answer.\n" });
});
