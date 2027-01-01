import { describe, expect, it } from "vitest";
import {
  INTERNAL_RUNTIME_CONTEXT_BEGIN,
  INTERNAL_RUNTIME_CONTEXT_END,
  OPENCLAW_RUNTIME_CONTEXT_NOTICE,
  RUNTIME_CONTEXT_PROMPT_HEADERS,
} from "../agents/internal-runtime-context.js";
import { RUNTIME_CONTEXT_FOOTER, RUNTIME_CONTEXT_HEADER } from "../llm/types.js";
import {
  createLiveAssistantTextProjection,
  MAX_LIVE_CHAT_BUFFER_CHARS,
} from "./live-chat-projector.js";
import { bufferVisibleText } from "./server-chat-buffer.js";
import { createChatRunState } from "./server-chat-state.js";

const CAP = MAX_LIVE_CHAT_BUFFER_CHARS;
const PRIVATE_FILLER = "PRIVATE_PAYLOAD ";

function projectState(source: string, managedMediaUrls?: string[]) {
  const state = createChatRunState();
  state.updateBuffer("reply", { delta: source, managedMediaUrls });
  return {
    state,
    live: state.resolveBuffer("reply").text,
    final: state.resolveBuffer("reply", { final: true }).text,
  };
}

function privateFiller(length: number): string {
  return PRIVATE_FILLER.repeat(Math.ceil(length / PRIVATE_FILLER.length)).slice(0, length);
}

function sourceAcrossBoundary(head: string, tail: string, cut = head.length - 2): string {
  const payloadLength = CAP + cut - head.length - tail.length;
  if (payloadLength < 0) {
    throw new Error("test source does not fit across the live buffer cap");
  }
  return head + privateFiller(payloadLength) + tail;
}

describe("live assistant eviction carry", () => {
  it.each([
    {
      name: "protected runtime context",
      head: `Before.\n${INTERNAL_RUNTIME_CONTEXT_BEGIN}\n`,
      tail: `\n${INTERNAL_RUNTIME_CONTEXT_END}\n[[audio_as_voice]]After.`,
      hidden: [INTERNAL_RUNTIME_CONTEXT_BEGIN, INTERNAL_RUNTIME_CONTEXT_END, "audio_as_voice"],
    },
    {
      name: "current runtime context",
      head: `Before.\n${RUNTIME_CONTEXT_HEADER}\n`,
      tail: `\n${RUNTIME_CONTEXT_FOOTER}\n[[audio_as_voice]]After.`,
      hidden: [RUNTIME_CONTEXT_HEADER, RUNTIME_CONTEXT_FOOTER, "audio_as_voice"],
    },
    {
      name: "inbound metadata JSON",
      head: 'Before.\nSender: ⟦openclaw:ctx⟧\n```json\n{"secret":"',
      tail: '"}\n```\n[[audio_as_voice]]After.',
      hidden: ["openclaw:ctx", "audio_as_voice"],
    },
    {
      name: "active memory",
      head: "Before.\nContext:\n<active_memory_plugin>\n",
      tail: "\n</active_memory_plugin>\n[[audio_as_voice]]After.",
      hidden: ["active_memory_plugin", "audio_as_voice"],
    },
    {
      name: "relevant memories",
      head: "Before.\n<relevant-memories>\n",
      tail: "\n</relevant-memories>\n[[audio_as_voice]]After.",
      hidden: ["relevant-memories", "audio_as_voice"],
    },
    {
      name: "MiniMax tool call",
      head: 'Before.\n<minimax:tool_call><invoke name="exec">',
      tail: "</invoke></minimax:tool_call>\n[[audio_as_voice]]After.",
      hidden: ["minimax:tool_call", "invoke", "audio_as_voice"],
    },
    {
      name: "tool-call XML",
      head: 'Before.\n<function_calls><invoke name="exec">',
      tail: "</invoke></function_calls>\n[[audio_as_voice]]After.",
      hidden: ["function_calls", "invoke", "audio_as_voice"],
    },
    {
      name: "legacy bracket tool call",
      head: 'Before.\n[TOOL_CALL] tool => "exec", args => {',
      tail: "}\n[/TOOL_CALL]\n[[audio_as_voice]]After.",
      hidden: ["TOOL_CALL", "audio_as_voice"],
    },
    {
      name: "downgraded tool call",
      head: 'Before.\n[Tool Call: exec]\narguments: {"command":"',
      tail: '"}\n[[audio_as_voice]]After.',
      hidden: ["Tool Call", "audio_as_voice"],
    },
    {
      name: "plain tool call",
      head: 'Before.\n[tool:exec]\n{"command":"',
      tail: '"}\n[[audio_as_voice]]After.',
      hidden: ["[tool:exec]", "audio_as_voice"],
    },
  ])("keeps $name hidden when its syntax crosses the cap", ({ head, tail, hidden }) => {
    const { live, final } = projectState(sourceAcrossBoundary(head, tail));

    expect(live).toBe(final);
    expect(live).toContain("After.");
    expect(live).not.toContain("PRIVATE_PAYLOAD");
    for (const marker of hidden) {
      expect(live).not.toContain(marker);
    }
  });

  it("keeps tool-call XML arguments hidden after a long pre-payload prefix crosses the cap", () => {
    const head = `Before.\n<invoke name="exec">${" ".repeat(700)}{"command":"`;
    const tail = `"}\n</invoke>\n[[audio_as_voice]]After.`;
    const source = sourceAcrossBoundary(head, tail, head.length + 100);

    const { live, final } = projectState(source);

    expect(live).toBe(final);
    expect(live).toContain("After.");
    expect(live).not.toContain("PRIVATE_PAYLOAD");
    expect(live).not.toContain("invoke");
    expect(live).not.toContain("audio_as_voice");
  });

  it("advances nested protected runtime-context depth across small rollover evictions", () => {
    const depth = 64;
    const openers = Array<string>(depth).fill(INTERNAL_RUNTIME_CONTEXT_BEGIN).join("\n");
    const head = `Before.\n${openers}\n`;
    const source = head + "S".repeat(CAP + 3_000 - head.length);
    const state = createChatRunState();
    const runId = "deep-protected-rollover";

    state.updateBuffer(runId, { delta: source });
    expect(state.resolveBuffer(runId).text).toBe("");
    const record = state.runs.get(runId)!;
    expect(record.evictionState?.runtimeContextDepth).toBe(depth);
    expect(record.evictionCarry?.length ?? 0).toBeLessThanOrEqual(160);

    for (let step = 0; step < 24; step += 1) {
      state.updateBuffer(runId, { delta: "x" });
      expect(state.resolveBuffer(runId).text).toBe("");
    }
    expect(record.evictionState?.runtimeContextDepth).toBe(depth);
    expect(record.evictionCarry?.length ?? 0).toBeLessThanOrEqual(160);

    for (let index = 0; index < depth; index += 1) {
      state.updateBuffer(runId, { delta: `\n${INTERNAL_RUNTIME_CONTEXT_END}` });
      expect(state.resolveBuffer(runId).text).toBe("");
    }
    state.updateBuffer(runId, { delta: "\nAfter." });

    const live = state.resolveBuffer(runId).text;
    const final = state.resolveBuffer(runId, { final: true }).text;
    expect(live).toBe("After.");
    expect(final).toBe("After.");
  });

  it("keeps the END delimiter at a line start when tail projection skips published items", () => {
    const state = createChatRunState();
    const runId = "protected-tail-line-start";
    state.updateBuffer(runId, {
      itemId: "saved",
      text: `Visible.\n${INTERNAL_RUNTIME_CONTEXT_BEGIN}\n${"S".repeat(CAP + 500)}`,
    });
    state.retireBuffer(runId, ["saved"]);
    state.updateBuffer(runId, {
      itemId: "tail",
      text: `\n${INTERNAL_RUNTIME_CONTEXT_END}\nAfter.`,
    });

    const live = state.resolveBuffer(runId).text;
    const final = state.resolveBuffer(runId, { final: true });

    expect(live).toBe("After.");
    expect(final.text).toBe("After.");
    expect(final.displayText).toBe("After.");
  });

  it("preserves protected depth when a committed item continues across eviction", () => {
    const state = createChatRunState();
    const runId = "protected-commit-reset";
    state.updateBuffer(runId, {
      itemId: "reply",
      text: `Visible.\n${INTERNAL_RUNTIME_CONTEXT_BEGIN}\n${"S".repeat(CAP + 1_000)}`,
    });
    const record = state.runs.get(runId)!;
    expect(record.evictionState?.runtimeContextDepth).toBe(1);

    state.retireBuffer(runId, ["reply"]);
    state.updateBuffer(runId, { itemId: "reply", delta: "\nmore" });
    expect(record.evictionState?.runtimeContextDepth).toBe(1);
    expect(state.resolveBuffer(runId).text).toBe("");
    expect(state.resolveBuffer(runId, { final: true }).text).toBe("");

    state.updateBuffer(runId, { delta: `\n${INTERNAL_RUNTIME_CONTEXT_END}\nAfter.` });
    expect(state.resolveBuffer(runId).text).toBe("After.");
    expect(state.resolveBuffer(runId, { final: true }).text).toBe("After.");
  });

  it("preserves protected depth across a replacement while the block remains open", () => {
    const state = createChatRunState();
    const runId = "protected-replacement";
    state.updateBuffer(runId, {
      itemId: "a",
      text: `Visible.\n${INTERNAL_RUNTIME_CONTEXT_BEGIN}\n${"A".repeat(1_000)}`,
    });
    state.updateBuffer(runId, {
      itemId: "b",
      text: `${"B".repeat(CAP + 1_000)}\n${INTERNAL_RUNTIME_CONTEXT_END}\nAfter.`,
    });
    expect(state.resolveBuffer(runId).text).toBe("After.");

    state.updateBuffer(runId, {
      itemId: "b",
      text: `${"C".repeat(CAP + 1_000)}\n${INTERNAL_RUNTIME_CONTEXT_END}\nAfter new.`,
      replace: true,
      replaceable: true,
    });

    const live = state.resolveBuffer(runId).text;
    const final = state.resolveBuffer(runId, { final: true });
    expect(live).toBe("After new.");
    expect(final.text).toBe("After new.");
    expect(final.displayText).toBe("After new.");
  });

  it("keeps a carrier notice hidden when the eviction edge splits its header", () => {
    const head = `Before.\n${RUNTIME_CONTEXT_PROMPT_HEADERS[0]}\n`;
    const cut = head.length - 2;
    const tail = `   ${OPENCLAW_RUNTIME_CONTEXT_NOTICE}\nAfter.`;
    const source = head + " ".repeat(CAP + cut - head.length - tail.length) + tail;

    const { live, final } = projectState(source);

    expect(live).toBe("After.");
    expect(final).toBe("After.");
  });

  it("keeps filtered directive and media syntax hidden across eviction edges", () => {
    const audioBase = "Before.\n[[audio_as_voice]]\nAfter.";
    const audioCut = "Before.\n[[audio_as_vo".length;
    const audioSource = audioBase + "x".repeat(CAP + audioCut - audioBase.length);
    const audio = projectState(audioSource);
    expect(audio.live).toBe(audio.final);
    expect(audio.live).toContain("After.");
    expect(audio.live).not.toContain("audio_as_voice");
    expect(audio.live).not.toContain("audio_as_vo");

    const manifest = "generated/final-report.png";
    const managedBase = `Before.\nMEDIA:${manifest}\nAfter.`;
    const managedSource = managedBase + "x".repeat(CAP + 12 - managedBase.length);
    const managed = projectState(managedSource, [manifest]);
    expect(managed.live).toBe(managed.final);
    expect(managed.live).toContain("After.");
    expect(managed.live).not.toContain("MEDIA:");
    expect(managed.live).not.toContain("report.png");

    const unmanagedBase = "Before.\nMEDIA:generated/unmanaged-report.png\nAfter.";
    const unmanagedSource = unmanagedBase + "x".repeat(CAP + 12 - unmanagedBase.length);
    const unmanaged = projectState(unmanagedSource, [manifest]);
    expect(unmanaged.live).toBe(unmanaged.final);
    expect(unmanaged.live).toHaveLength(CAP);
    expect(unmanaged.live.startsWith("A:generated/unmanaged-report.png")).toBe(true);
    expect(unmanaged.live).toContain("After.");
  });

  it("withholds an unfinished media directive after the prefix is evicted", () => {
    const { live } = projectState(`Before.\nMEDIA:${"A".repeat(CAP + 100)}`, ["./plot.png"]);

    expect(live).toBe("");
  });

  it("combines metadata eviction with an open Markdown fence", () => {
    const prefix = "Before.\nSender: ⟦openclaw:ctx⟧\n```json\n{}\n```\n\n```md\n";
    const tail = "\n```\n[[audio_as_voice]]After.";
    const source = prefix + "S".repeat(CAP - tail.length) + tail;

    const { live, final } = projectState(source);

    expect(live).toBe(final);
    expect(live).toContain("After.");
    expect(live).not.toContain("openclaw:ctx");
    expect(live).not.toContain("audio_as_voice");
  });

  it("carries syntax through single, chunked, replaced, and continued updates", () => {
    const source = sourceAcrossBoundary(
      'Before.\nSender: ⟦openclaw:ctx⟧\n```json\n{"secret":"',
      '"}\n```\n[[audio_as_voice]]After.',
    );

    const chunked = createChatRunState();
    for (let offset = 0; offset < source.length; offset += 65_536) {
      chunked.updateBuffer("reply", { delta: source.slice(offset, offset + 65_536) });
    }
    expect(chunked.resolveBuffer("reply").text).toBe(
      chunked.resolveBuffer("reply", { final: true }).text,
    );
    expect(chunked.resolveBuffer("reply").text).not.toContain("PRIVATE_PAYLOAD");

    const replaced = createChatRunState();
    replaced.updateBuffer("reply", { delta: "stale prefix" });
    replaced.updateBuffer("reply", { text: source, replace: true, replaceable: true });
    expect(replaced.resolveBuffer("reply").text).toContain("After.");
    expect(replaced.resolveBuffer("reply").text).not.toContain("PRIVATE_PAYLOAD");

    replaced.updateBuffer("reply", { delta: " More." });
    expect(replaced.resolveBuffer("reply").text).toBe("After. More.");
  });

  it("keeps published snapshots capped across continuation, replacement, and final projection", () => {
    const state = createChatRunState();
    const runId = "capped-reply";
    const managedMediaUrls = ["chart.png"];

    state.updateBuffer(runId, { delta: "Start.\n", managedMediaUrls });
    let live = state.resolveBuffer(runId);
    let sent = "";
    const publish = () => {
      live = state.resolveBuffer(runId);
      expect(live.text.length).toBeLessThanOrEqual(CAP);
      expect(live.text).not.toContain("openclaw:ctx");
      expect(live.text).not.toContain("PRIVATE_SENDER");
      expect(live.text).not.toContain("MEDIA:");
      const delta = state.takeBufferDelta(runId, live.text);
      if (delta?.replace) {
        sent = delta.deltaText;
      } else if (delta?.deltaText) {
        sent += delta.deltaText;
      }
      expect(sent).toBe(live.text);
    };

    publish();
    state.updateBuffer(runId, {
      delta:
        'Sender: ⟦openclaw:ctx⟧\n```json\n{"label":"PRIVATE_SENDER"}\n```\n\n' +
        "MEDIA:chart.png\nVisible.\n",
      managedMediaUrls,
    });
    publish();
    expect(live.text).toBe("Start.\n\nVisible.");

    const fillLength = CAP - live.text.length;
    for (let offset = 0; offset < fillLength; offset += 16_384) {
      state.updateBuffer(runId, { delta: "A".repeat(Math.min(16_384, fillLength - offset)) });
    }
    publish();
    expect(live.text).toHaveLength(CAP);
    expect(state.runs.get(runId)?.buffer).toBe(live.text);

    state.updateBuffer(runId, { delta: "BC" });
    publish();
    expect(live.text).toHaveLength(CAP);
    expect(state.runs.get(runId)?.display?.current.delta).toBeNull();
    expect(live.text).toBe(sent);

    state.updateBuffer(runId, { delta: "DEF" });
    publish();
    expect(live.text).toHaveLength(CAP);
    expect(state.runs.get(runId)?.display?.current.delta).toBeNull();
    expect(live.text.endsWith("BCDEF")).toBe(true);
    expect(state.runs.get(runId)?.display?.unsentDelta).toBe("");

    state.updateBuffer(runId, {
      delta: '\nConversation info: ⟦openclaw:ctx⟧\n```json\n{"label":"PRIVATE_SENDER"}\n```\n\n',
      managedMediaUrls,
    });
    publish();
    expect(live.text).not.toContain("openclaw:ctx");
    expect(live.text).not.toContain("PRIVATE_SENDER");

    const final = state.resolveBuffer(runId, { final: true });
    expect(final.text.length).toBeLessThanOrEqual(CAP);
    expect(final.text.endsWith("BCDEF")).toBe(true);
    expect(final.text).not.toContain("openclaw:ctx");
    expect(final.text).not.toContain("PRIVATE_SENDER");
    const capturedFinal = state.captureFinalBuffer(runId)();
    expect(capturedFinal.text).toBe(final.text);
    expect(capturedFinal.text.length).toBeLessThanOrEqual(CAP);
  });

  it("does not carry a completed tool call into the next window", () => {
    for (const prefix of [
      'Before.\n[Tool Call: exec]\narguments: {"command":"ls"}\n',
      'Before.\n[tool:exec]\n{"command":"ls"}\n',
    ]) {
      const projection = createLiveAssistantTextProjection({ final: true });
      projection.replace((prefix + "S".repeat(CAP - prefix.length + 100)).slice(0, CAP));
      expect(projection.getEvictionPrefix()).toBeUndefined();
    }
  });

  it("publishes an append that arrives after a UTF-16-safe eviction in the same flush", () => {
    const state = createChatRunState();
    const runId = "utf16-rollover-append";
    const emoji = "😀";
    state.updateBuffer(runId, { delta: `${emoji}${"A".repeat(CAP - emoji.length)}` });
    const initial = state.resolveBuffer(runId);
    expect(initial.text).toHaveLength(CAP);
    const first = state.takeBufferDelta(runId, initial.text);
    let sent = first?.replace ? first.deltaText : (first?.deltaText ?? "");

    state.updateBuffer(runId, { delta: "B" });
    state.updateBuffer(runId, { delta: "C" });
    const live = state.resolveBuffer(runId);
    const delta = state.takeBufferDelta(runId, live.text);
    if (delta?.replace) {
      sent = delta.deltaText;
    } else if (delta?.deltaText) {
      sent += delta.deltaText;
    }

    expect(live.text).toHaveLength(CAP);
    expect(live.text.endsWith("BC")).toBe(true);
    expect(sent).toBe(live.text);
  });

  it("preserves nested protected runtime context across rollover", () => {
    const head = `Before.\n${INTERNAL_RUNTIME_CONTEXT_BEGIN}\n${INTERNAL_RUNTIME_CONTEXT_BEGIN}\n`;
    const outerSecret = "OUTER_PROTECTED_SECRET";
    const tail = `\n${INTERNAL_RUNTIME_CONTEXT_END}\n${outerSecret}\n${INTERNAL_RUNTIME_CONTEXT_END}\n[[audio_as_voice]]After.`;
    const source = sourceAcrossBoundary(head, tail, head.length + 100);

    const oneShot = projectState(source);
    const assertFiltered = (text: string) => {
      expect(text).toContain("After.");
      expect(text).not.toContain("PRIVATE_PAYLOAD");
      expect(text).not.toContain(outerSecret);
      expect(text).not.toContain(INTERNAL_RUNTIME_CONTEXT_BEGIN);
      expect(text).not.toContain(INTERNAL_RUNTIME_CONTEXT_END);
      expect(text).not.toContain("audio_as_voice");
    };
    expect(oneShot.live).toBe("After.");
    expect(oneShot.final).toBe("After.");

    const chunked = createChatRunState();
    for (let offset = 0; offset < source.length; offset += 16_384) {
      chunked.updateBuffer("nested", { delta: source.slice(offset, offset + 16_384) });
      const live = chunked.resolveBuffer("nested");
      expect(live.text.length).toBeLessThanOrEqual(CAP);
      expect(live.text).not.toContain(PRIVATE_FILLER);
      expect(live.text).not.toContain(outerSecret);
      expect(live.text).not.toContain("audio_as_voice");
    }
    assertFiltered(chunked.resolveBuffer("nested").text);
    expect(chunked.resolveBuffer("nested", { final: true }).text).toBe("After.");

    const replaced = createChatRunState();
    replaced.updateBuffer("nested", { delta: "stale prefix" });
    replaced.updateBuffer("nested", { text: source, replace: true, replaceable: true });
    const replacedLive = replaced.resolveBuffer("nested").text;
    const replacedFinal = replaced.resolveBuffer("nested", { final: true }).text;
    assertFiltered(replacedLive);
    expect(replacedLive).toBe(replacedFinal);
    replaced.updateBuffer("nested", { delta: " More." });
    const live = replaced.resolveBuffer("nested").text;
    const final = replaced.resolveBuffer("nested", { final: true }).text;
    expect(live).toBe(final);
    expect(live.endsWith("After. More.")).toBe(true);
    expect(live).not.toContain(outerSecret);
  });

  it("keeps an ordinary Context heading visible after rollover", () => {
    const prefix = "Before.\nContext:\n";
    const visible = "Ordinary answer.";
    const hiddenDirective = "[[audio_as_voice]]";
    const source =
      prefix +
      visible +
      hiddenDirective +
      "V".repeat(CAP - visible.length - hiddenDirective.length);
    const state = createChatRunState();
    state.updateBuffer("context", { delta: source });
    const live = state.resolveBuffer("context").text;
    const final = state.resolveBuffer("context", { final: true }).text;

    expect(live).toBe(final);
    expect(live).toContain("Context:\nOrdinary answer.");
    expect(live).not.toContain("<active_memory_plugin>");
    expect(live).not.toContain("audio_as_voice");
    expect(live.length).toBeLessThanOrEqual(CAP);
  });

  it("keeps an encoded MiniMax envelope hidden across the cap", () => {
    const head = [
      "Before.",
      "]<]minimax[>[<tool_call>",
      ']<]minimax[>[<invoke name="exec">]<]minimax[>[<command>printf ',
    ].join("\n");
    const tail = [
      "",
      "]<]minimax[>[</command>",
      "]<]minimax[>[</invoke>]<]minimax[>[</tool_call>",
      "[[audio_as_voice]]After.",
    ].join("\n");
    const { live, final } = projectState(sourceAcrossBoundary(head, tail));

    expect(live).toBe(final);
    expect(live).toContain("After.");
    expect(live).not.toContain("PRIVATE_PAYLOAD");
    for (const marker of [
      "minimax",
      "<tool_call>",
      "</tool_call>",
      "<invoke",
      "</invoke>",
      "command",
      "audio_as_voice",
    ]) {
      expect(live).not.toContain(marker);
    }
  });

  it("rebuilds the full projector with current managed media after a published item", () => {
    const state = createChatRunState();
    const runId = "media-reset";
    const managed = ["chart.png"];
    state.updateBuffer(runId, { itemId: "saved", text: `Saved.${"M".repeat(1_000)}` });
    state.retireBuffer(runId, ["saved"]);
    state.updateBuffer(runId, { itemId: "tail", text: "Visible.\n", managedMediaUrls: managed });
    expect(state.resolveBuffer(runId).text).toBe("Visible.\n");

    state.updateBuffer(runId, {
      delta: "MEDIA:chart.png\n",
      managedMediaUrls: managed,
    });
    state.resolveBuffer(runId);

    state.updateBuffer(runId, { delta: "A".repeat(CAP) });
    const live = state.resolveBuffer(runId).text;
    expect(live).not.toContain("MEDIA:");
    expect(live).not.toContain("chart.png");
    expect(live).not.toContain("Saved.");
    const final = state.resolveBuffer(runId, { final: true });
    expect(final.text).not.toContain("MEDIA:");
    expect(final.text).not.toContain("chart.png");
    expect(live).toBe(final.displayText ?? final.text);
  });

  it("reuses the live tail projection while a published item overlaps the window", () => {
    const state = createChatRunState();
    const runId = "reuse-tail";
    const saved = `Saved.${"R".repeat(2_000)}`;
    state.updateBuffer(runId, { itemId: "saved", text: saved });
    state.retireBuffer(runId, ["saved"]);
    state.updateBuffer(runId, { itemId: "tail", text: "Visible.\n" });
    state.resolveBuffer(runId);

    state.updateBuffer(runId, { delta: "A".repeat(CAP + 1_000 - saved.length - 9) });
    state.resolveBuffer(runId);
    const beforeRollover = state.runs.get(runId)!;
    expect(bufferVisibleText(beforeRollover)).not.toBe(beforeRollover.rawBuffer);

    for (let step = 0; step < 12; step += 1) {
      state.updateBuffer(runId, { delta: `step-${step.toString(36)} ` });
      const live = state.resolveBuffer(runId);
      const record = state.runs.get(runId)!;
      expect(record.rawOffset).toBeGreaterThan(0);
      expect(bufferVisibleText(record)).not.toBe(record.rawBuffer);
      expect(record.display?.tailProjector).toBeDefined();
      if (step > 0) {
        expect(record.display?.tailProjector).toBe(beforeRollover.display?.tailProjector);
      }
      expect(live.text.length).toBeLessThanOrEqual(CAP);
      expect(live.text).toContain("Visible.");
      expect(live.text.endsWith(`step-${step.toString(36)} `)).toBe(true);
    }
    const live = state.resolveBuffer(runId).text;
    const final = state.resolveBuffer(runId, { final: true });
    expect(live).toBe(final.displayText ?? final.text);
  });
});
