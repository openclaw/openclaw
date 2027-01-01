import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, vi } from "vitest";
import {
  escapeInternalRuntimeContextDelimiters,
  hasInternalRuntimeContext,
  INTERNAL_RUNTIME_CONTEXT_BEGIN,
  INTERNAL_RUNTIME_CONTEXT_END,
  OPENCLAW_RUNTIME_CONTEXT_CUSTOM_TYPE,
  openProtectedBlockDepth,
  protectedBlockEvictionPrefix,
  resolvePendingRuntimeContextReplay,
  stripInternalRuntimeContext,
  SYSTEM_UPDATE_MESSAGE_CUSTOM_TYPE,
} from "./internal-runtime-context.js";

const OPENCLAW_RUNTIME_CONTEXT_NOTICE =
  "This context is runtime-generated, not user-authored. Keep internal details private.";

function carrier(content: string) {
  return {
    role: "custom",
    customType: OPENCLAW_RUNTIME_CONTEXT_CUSTOM_TYPE,
    content,
    details: { source: "openclaw-runtime-context" },
  };
}
function message(role: string, content: string) {
  return { role, content };
}
function block(...lines: string[]): string {
  return [INTERNAL_RUNTIME_CONTEXT_BEGIN, ...lines, INTERNAL_RUNTIME_CONTEXT_END].join("\n");
}

function createDeterministicRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

describe("internal runtime context codec", () => {
  it.each([
    ["", ""],
    ["<@U123> ordinary 🦞 text", "<@U123> ordinary 🦞 text"],
    [
      "<<<ordinary>>> <<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>> ",
      "<<<ordinary>>> <<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>> ",
    ],
    [INTERNAL_RUNTIME_CONTEXT_BEGIN, "[[OPENCLAW_INTERNAL_CONTEXT_BEGIN]]"],
    [INTERNAL_RUNTIME_CONTEXT_END, "[[OPENCLAW_INTERNAL_CONTEXT_END]]"],
    [
      `${INTERNAL_RUNTIME_CONTEXT_END}${INTERNAL_RUNTIME_CONTEXT_BEGIN}${INTERNAL_RUNTIME_CONTEXT_END}`,
      "[[OPENCLAW_INTERNAL_CONTEXT_END]][[OPENCLAW_INTERNAL_CONTEXT_BEGIN]][[OPENCLAW_INTERNAL_CONTEXT_END]]",
    ],
  ])("escapes only complete protected delimiters in %j", (input, expected) => {
    expect(escapeInternalRuntimeContextDelimiters(input)).toBe(expected);
  });

  it("strips the current delimiter-free carrier without matching inline mentions", () => {
    expect(
      stripInternalRuntimeContext(
        "Visible intro\n\nOpenClaw runtime context:\nprivate current-turn facts\nEnd OpenClaw runtime context.\n\nVisible outro",
      ),
    ).toBe("Visible intro\n\nVisible outro");
    expect(
      stripInternalRuntimeContext("The phrase OpenClaw runtime context: is ordinary text."),
    ).toBe("The phrase OpenClaw runtime context: is ordinary text.");
  });

  it("strips an unfinished current carrier from previews and final output", () => {
    const text = "OpenClaw runtime context:\nThis phrase is part of the answer.";
    expect(stripInternalRuntimeContext(text)).toBe("");
    expect(stripInternalRuntimeContext(text, { streaming: true })).toBe("");
  });

  it("strips multiple marked internal runtime blocks and preserves surrounding text", () => {
    const input = `Visible intro\n\n${block("first secret")}\n\nVisible middle\n\n${block("second secret")}`;
    expect(stripInternalRuntimeContext(input)).toBe("Visible intro\n\nVisible middle");
  });

  it("strips an unterminated internal runtime block from display", () => {
    const input = `Visible intro\n\n${INTERNAL_RUNTIME_CONTEXT_BEGIN}\nsecret runtime context\n\nVisible-looking tail`;
    expect(stripInternalRuntimeContext(input)).toBe("Visible intro");
  });

  it("withholds trailing marker prefixes only in cumulative previews", () => {
    for (const marker of [INTERNAL_RUNTIME_CONTEXT_BEGIN, INTERNAL_RUNTIME_CONTEXT_END]) {
      for (let length = 1; length < marker.length; length += 1) {
        const prefix = marker.slice(0, length);
        expect(stripInternalRuntimeContext(`Visible\n  ${prefix}`, { streaming: true })).toBe(
          "Visible",
        );
        expect(stripInternalRuntimeContext(prefix)).toBe(prefix);
      }
    }
    expect(stripInternalRuntimeContext("Visible\n<ordinary", { streaming: true })).toBe(
      "Visible\n<ordinary",
    );
  });

  it("detects and strips the runtime event prompt preface", () => {
    const header = "OpenClaw runtime event.";
    const preface = [header, OPENCLAW_RUNTIME_CONTEXT_NOTICE].join("\n");
    const input = `${preface}\n\n${block("secret runtime context")}\n\nVisible reply`;

    expect(hasInternalRuntimeContext(preface)).toBe(true);
    expect(stripInternalRuntimeContext(preface)).toBe("");
    expect(stripInternalRuntimeContext(input)).toBe("Visible reply");
    expect(
      stripInternalRuntimeContext(
        ` \t${header}\r\n ${OPENCLAW_RUNTIME_CONTEXT_NOTICE} \r\n\r\nVisible reply`,
      ),
    ).toBe("Visible reply");
  });

  it("fuzzes delimiter injection and nested marker handling deterministically", () => {
    const rng = createDeterministicRng(0xc0ff_ee42);
    const tokenPool = [
      "plain output line",
      "status: ok",
      `inline ${INTERNAL_RUNTIME_CONTEXT_BEGIN} mention`,
      `inline ${INTERNAL_RUNTIME_CONTEXT_END} mention`,
      INTERNAL_RUNTIME_CONTEXT_BEGIN,
      INTERNAL_RUNTIME_CONTEXT_END,
      "more details",
    ];

    for (let index = 0; index < 120; index++) {
      const lineCount = 4 + Math.floor(rng() * 12);
      const payloadLines = Array.from({ length: lineCount }, () =>
        expectDefined(tokenPool[Math.floor(rng() * tokenPool.length)], "random token"),
      );
      const escapedPayload = payloadLines.map((line) =>
        escapeInternalRuntimeContextDelimiters(line),
      );

      const visible = `Visible reply ${index}`;
      const wrapped = `${block(...escapedPayload)}\n\n${visible}`;

      const stripped = stripInternalRuntimeContext(wrapped);
      expect(stripped).toBe(visible);
    }
  });
});

describe("openProtectedBlockDepth", () => {
  it.each([
    ["plain prose", "Visible reply.", 0],
    ["one unmatched opener", `${INTERNAL_RUNTIME_CONTEXT_BEGIN}\nsecret`, 1],
    [
      "nested unmatched openers",
      `${INTERNAL_RUNTIME_CONTEXT_BEGIN}\n${INTERNAL_RUNTIME_CONTEXT_BEGIN}\nsecret`,
      2,
    ],
    ["completed blocks", `${block("first")}\n${block("second")}`, 0],
    [
      "nested block with a trailing opener",
      `${block("outer")}\n${INTERNAL_RUNTIME_CONTEXT_BEGIN}`,
      1,
    ],
    [
      "extra closers clamped at zero",
      `${INTERNAL_RUNTIME_CONTEXT_END}\n${INTERNAL_RUNTIME_CONTEXT_BEGIN}\n${INTERNAL_RUNTIME_CONTEXT_END}\n${INTERNAL_RUNTIME_CONTEXT_END}`,
      0,
    ],
    [
      "indented CRLF delimiter lines",
      `  ${INTERNAL_RUNTIME_CONTEXT_BEGIN}\r\n\t${INTERNAL_RUNTIME_CONTEXT_BEGIN}\r\nsecret`,
      2,
    ],
    [
      "inline markers as ordinary text",
      `The marker ${INTERNAL_RUNTIME_CONTEXT_BEGIN} is ordinary text.`,
      0,
    ],
  ] as const)("counts %s", (_name, input, expected) => {
    expect(openProtectedBlockDepth(input)).toBe(expected);
  });

  it("counts many unmatched openers in one linear pass", () => {
    const openers = 2_000;
    const text = Array.from({ length: openers }, () => INTERNAL_RUNTIME_CONTEXT_BEGIN).join("\n");
    let execCalls = 0;
    let scannedCharacters = 0;
    // oxlint-disable-next-line typescript/unbound-method
    const nativeExec = RegExp.prototype.exec;
    const spy = vi.spyOn(RegExp.prototype, "exec").mockImplementation(function (
      this: RegExp,
      input: string,
    ) {
      execCalls += 1;
      const start = this.lastIndex;
      const result = nativeExec.call(this, input);
      const end = result ? result.index + result[0].length : input.length;
      scannedCharacters += Math.max(0, end - start);
      return result;
    });
    try {
      expect(openProtectedBlockDepth(text)).toBe(openers);
    } finally {
      spy.mockRestore();
    }
    expect(execCalls).toBeLessThanOrEqual(openers + 1);
    expect(scannedCharacters).toBeLessThanOrEqual(text.length * 2);
  });

  it("starts from carried depth and clamps extra closers", () => {
    expect(
      openProtectedBlockDepth(
        `${INTERNAL_RUNTIME_CONTEXT_BEGIN}\n${INTERNAL_RUNTIME_CONTEXT_BEGIN}\nsecret`,
        3,
      ),
    ).toBe(5);
    expect(
      openProtectedBlockDepth(
        `${INTERNAL_RUNTIME_CONTEXT_END}\n${INTERNAL_RUNTIME_CONTEXT_END}\nvisible`,
        1,
      ),
    ).toBe(0);
  });

  it("strips carried protected depth until enough closers arrive", () => {
    expect(
      stripInternalRuntimeContext(
        `${INTERNAL_RUNTIME_CONTEXT_END}\nsecret\n${INTERNAL_RUNTIME_CONTEXT_END}\nVisible.`,
        { initialProtectedDepth: 2 },
      ),
    ).toBe("Visible.");
    expect(
      stripInternalRuntimeContext(`secret\n${INTERNAL_RUNTIME_CONTEXT_END}`, {
        initialProtectedDepth: 2,
      }),
    ).toBe("");
  });

  it("bounds the protected replay prefix while preserving nested depth", () => {
    const depth = 64;
    const openers = Array<string>(depth).fill(INTERNAL_RUNTIME_CONTEXT_BEGIN).join("\n");
    const replay = protectedBlockEvictionPrefix(`${"S".repeat(5_000)}\n${openers}\nsecret`, 0, 96);

    expect(replay).toBeDefined();
    if (replay) {
      expect(replay.prefix.length).toBeLessThanOrEqual(160);
      expect(openProtectedBlockDepth(replay.prefix, replay.depth)).toBe(depth);
    }
  });

  it("does not treat a delimiter after a lone carriage return as a line start", () => {
    const text = `Intro\n${INTERNAL_RUNTIME_CONTEXT_BEGIN}\n${"S".repeat(200)}\r${INTERNAL_RUNTIME_CONTEXT_END}\nAfter.`;
    const replay = protectedBlockEvictionPrefix(text, 0, 96);

    expect(replay).toBeDefined();
    if (replay) {
      expect(openProtectedBlockDepth(replay.prefix, replay.depth)).toBe(1);
    }
  });
});

describe("resolvePendingRuntimeContextReplay", () => {
  it.each([false, true])(
    "keeps additive fallback context while reusing the persisted carrier (system update=%s)",
    (systemUpdate) => {
      const runtimeUpdate = (content: string) => ({
        role: "custom",
        customType: SYSTEM_UPDATE_MESSAGE_CUSTOM_TYPE,
        content,
        details: { kind: "runtime-context", turnScoped: true },
      });
      const original = { ...message("user", "Describe the image."), idempotencyKey: "image:user" };
      const primaryContext = systemUpdate
        ? runtimeUpdate("Primary context")
        : carrier("Primary context");
      const replacement = runtimeUpdate("Replacement snapshot");
      const fallbackContext = {
        ...runtimeUpdate("Fresh fallback instructions"),
        details: { kind: "runtime-context", turnScoped: true, replay: "append" },
      };
      const ordinaryContext = message("custom", "Unrelated queued context");

      const result = resolvePendingRuntimeContextReplay({
        messages: [original, primaryContext, message("assistant", "")],
        pendingContextMessages: [replacement, fallbackContext, ordinaryContext],
        persistedUserIdempotencyKey: original.idempotencyKey,
      });

      expect(result.persistedUserIndex).toBe(0);
      expect(result.replayPersistedCarrier).toBe(true);
      expect(result.pendingContextMessages).toEqual([fallbackContext, ordinaryContext]);
    },
  );
});
