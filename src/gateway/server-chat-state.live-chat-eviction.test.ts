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

  it("keeps a carrier notice hidden when the eviction edge splits its header", () => {
    const head = `Before.\n${RUNTIME_CONTEXT_PROMPT_HEADERS[0]}\n`;
    const cut = head.length - 2;
    const tail = `   ${OPENCLAW_RUNTIME_CONTEXT_NOTICE}\nAfter.`;
    const source = head + " ".repeat(CAP + cut - head.length - tail.length) + tail;

    const { live, final } = projectState(source);

    expect(live).toBe("After.");
    expect(final).toBe("After.");
  });

  it("keeps directive and media syntax intact across eviction edges", () => {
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
    expect(unmanaged.live).toContain("MEDIA:generated/unmanaged-report.png");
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
});
