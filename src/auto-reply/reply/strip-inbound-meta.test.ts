import { describe, it, expect, vi } from "vitest";
import {
  MESSAGE_TOOL_DELIVERY_HINTS,
  MESSAGE_TOOL_ONLY_DELIVERY_HINT,
} from "../../plugin-sdk/message-tool-delivery-hints.js";
import { createTextProjection } from "../../shared/text/text-projection.js";
import type { TemplateContext } from "../templating.js";
import { markInboundContextLabel } from "./inbound-context-marker.js";
import { buildInboundUserContext } from "./inbound-meta.js";
import { stripUnclosedActiveMemorySuffix } from "./strip-inbound-meta-stream.js";
import {
  createInboundMetadataStreamProjector,
  extractInboundSenderLabel,
  hasInboundMetadataSentinel,
  stripInboundMetadata,
  stripLeadingInboundMetadata,
} from "./strip-inbound-meta.js";

function metadataBlock(label: string, value: unknown, pretty = false) {
  return `${markInboundContextLabel(label)}\n\`\`\`json\n${JSON.stringify(value, null, pretty ? 2 : undefined)}\n\`\`\``;
}

const CONV_BLOCK = metadataBlock("Conversation info:", {
  message_id: "msg-abc",
  sender: { id: "+1555000" },
});

const LEGACY_PRETTY_CONV_BLOCK = metadataBlock(
  "Conversation info:",
  { message_id: "msg-abc" },
  true,
);

const LEGACY_REQUESTER_HINT =
  'requester_profile is the verified linked requester. For "assign to me", use sessions assign_owner with ownerType="human" and ownerId=requester_profile.id, if available.';
const LEGACY_REQUESTER_BLOCK = `${markInboundContextLabel("Conversation info:")}\n\`\`\`json\n${JSON.stringify({ requester_profile: { id: "human-1", display_name: "Ada" } })}\n\`\`\``;

const SENDER_BLOCK = metadataBlock("Sender:", { label: "Alice", name: "Alice" }, true);

const UNTRUSTED_CONTEXT_BLOCK = `${markInboundContextLabel("Context:")}
<<<EXTERNAL_UNTRUSTED_CONTENT id="deadbeefdeadbeef">>>
Source: Channel metadata
---
private context
<<<END_EXTERNAL_UNTRUSTED_CONTENT id="deadbeefdeadbeef">>>`;

const ACTIVE_MEMORY_PREFIX_BLOCK = `Context:
<active_memory_plugin>
User prefers aisle seats and extra buffer on connections.
</active_memory_plugin>`;

const CHAT_WINDOW_CONTEXT_BLOCK = `${markInboundContextLabel("Conversation context (chronological, selected for current message):")}
#10 2026-07-02T12:00:00Z Alice: prior generated context
#11 2026-07-02T12:01:00Z Bob: more generated context`;

const CHAT_HISTORY_PROSE_BLOCK = `${markInboundContextLabel("Chat history since last reply:")}
#1001 sam.rivera: did anyone see the game last night
#1002 lee.chen: yeah it was wild`;

describe("stripInboundMetadata", () => {
  const streamProjection = () =>
    createTextProjection([
      {
        transform: stripInboundMetadata,
        create: createInboundMetadataStreamProjector,
      },
    ]);
  const withUnclosed = (withhold: boolean) => (text: string) =>
    withhold
      ? stripUnclosedActiveMemorySuffix(stripInboundMetadata(text))
      : stripInboundMetadata(text);

  it.each([
    ["Context header text", "\nContext: my project uses TypeScript\n"],
    ["mid-line Context mention", "\nSee the Context: section below\n"],
  ])("fast-path: preserves ordinary %s byte-identically", (_name, input) => {
    expect(hasInboundMetadataSentinel(input)).toBe(false);
    expect(stripInboundMetadata(input)).toBe(input);
  });

  it.each(["\n", "\r\n"])(
    "strips the historical requester companion before chained metadata with %j newlines",
    (newline) => {
      const body = `assign this to me\n\nQuoted guidance:\n${LEGACY_REQUESTER_HINT}`;
      const input =
        `${LEGACY_REQUESTER_BLOCK}\n\n${LEGACY_REQUESTER_HINT}\n\n${SENDER_BLOCK}\n\n${body}`.replaceAll(
          "\n",
          newline,
        );
      expect(stripInboundMetadata(input)).toBe(body.replaceAll("\n", newline));
      expect(stripLeadingInboundMetadata(input)).toBe(body.replaceAll("\n", newline));
    },
  );

  it.each([
    ["no requester", {}],
    ["null requester", { requester_profile: null }],
    [
      "current requester hint",
      { requester_profile: { id: "human-1" }, requester_profile_hint: LEGACY_REQUESTER_HINT },
    ],
  ])("preserves user guidance after %s metadata", (_name, metadata) => {
    const prefix = metadataBlock("Conversation info:", metadata);
    const body = `${LEGACY_REQUESTER_HINT}\n\nPlease explain this instruction.`;
    expect(stripInboundMetadata(`${prefix}\n\n${body}`)).toBe(body);
    expect(stripLeadingInboundMetadata(`${prefix}\n\n${body}`)).toBe(body);
  });

  it.each([
    `${LEGACY_REQUESTER_HINT} Extra user text.\n\nPlease explain.`,
    `${LEGACY_REQUESTER_HINT}\nPlease explain.`,
    `Please explain.\n\n${LEGACY_REQUESTER_HINT}`,
  ])("preserves requester guidance outside its historical companion frame", (body) => {
    expect(stripInboundMetadata(`${LEGACY_REQUESTER_BLOCK}\n\n${body}`)).toBe(body);
    expect(stripLeadingInboundMetadata(`${LEGACY_REQUESTER_BLOCK}\n\n${body}`)).toBe(body);
  });

  it("preserves standalone exact requester guidance", () => {
    const body = `${LEGACY_REQUESTER_HINT}\n\nPlease explain.`;
    expect(stripInboundMetadata(body)).toBe(body);
    expect(stripLeadingInboundMetadata(body)).toBe(body);
  });

  it.each([
    ["legacy pretty JSON", LEGACY_PRETTY_CONV_BLOCK],
    ["chained metadata", `${CONV_BLOCK}\n\n${SENDER_BLOCK}`],
    ["chat-window context", `${CONV_BLOCK}\n\n${CHAT_WINDOW_CONTEXT_BLOCK}`],
    ["chat-history prose", `${CONV_BLOCK}\n\n${CHAT_HISTORY_PROSE_BLOCK}`],
  ])("strips %s", (_name, prefix) => {
    expect(stripInboundMetadata(`${prefix}\n\nCan you help me?`)).toBe("Can you help me?");
  });

  it("handles metadata block with no user text after it", () => {
    expect(stripInboundMetadata(CONV_BLOCK)).toBe("");
  });

  it.each(["\n", "\r\n"])(
    "preserves visible whitespace when stripping metadata with %j newlines",
    (newline) => {
      const body = `  Indented message${newline}Second line  `;
      const input = `${CONV_BLOCK.replaceAll("\n", newline)}${newline}${body}`;
      expect(stripInboundMetadata(input)).toBe(body);
      expect(stripLeadingInboundMetadata(input)).toBe(body);
    },
  );

  it("strips trailing Untrusted context metadata suffix blocks", () => {
    const input = `Actual message body\n\n${UNTRUSTED_CONTEXT_BLOCK}`;
    expect(hasInboundMetadataSentinel(input)).toBe(true);
    expect(stripInboundMetadata(input)).toBe("Actual message body");
  });

  it.each([
    ["ambient envelope", "#35676 Keśava: No wtf"],
    ["ordinary JSON fence", 'Here is my code:\n```json\n{"key": "value"}\n```'],
    ["plain context", "Context:\nThis is plain user text"],
    [
      "context header suffix",
      "Context: production incident\nSource: pager alert\nPlease summarize",
    ],
    [
      "source mention",
      "Context:\nHere is the situation I need help with.\nSource: https://example.com/incident\nPlease summarize the root cause.",
    ],
    ["copied external marker", 'Context:\n<<<EXTERNAL_UNTRUSTED_CONTENT id="copied">>>\nkeep this'],
    [
      "inline active-memory tag",
      "Context:\nThis line mentions <active_memory_plugin> inline\nWhat should I grab on the way?",
    ],
    ["missing JSON fence", "Sender:\nname: test\nHello from user"],
  ])("preserves %s", (_name, input) => {
    expect(stripInboundMetadata(input)).toBe(input);
  });

  it("strips a leading active-memory prompt prefix block from visible user text", () => {
    const input = `${ACTIVE_MEMORY_PREFIX_BLOCK}\n\nWhat should I grab on the way?`;
    expect(hasInboundMetadataSentinel(input)).toBe(true);
    expect(stripInboundMetadata(input)).toBe("What should I grab on the way?");
  });

  it.each([
    ["active-memory", ACTIVE_MEMORY_PREFIX_BLOCK],
    ["chat-window context", CHAT_WINDOW_CONTEXT_BLOCK],
    ["chat-history prose", CHAT_HISTORY_PROSE_BLOCK],
    ["delivery hint and metadata", `${MESSAGE_TOOL_ONLY_DELIVERY_HINT}\n\n${CONV_BLOCK}`],
    ["delivery hint", MESSAGE_TOOL_ONLY_DELIVERY_HINT],
  ])("strips leading %s", (_name, prefix) => {
    expect(stripLeadingInboundMetadata(`${prefix}\n\nActual user message`)).toBe(
      "Actual user message",
    );
  });

  it.each([stripInboundMetadata, stripLeadingInboundMetadata])(
    "%s strips active-memory after earlier text",
    (strip) => {
      const input = `Queued earlier user turn\n\n${ACTIVE_MEMORY_PREFIX_BLOCK}\n\nWhat should I grab on the way?`;
      expect(strip(input)).toBe("Queued earlier user turn\n\nWhat should I grab on the way?");
    },
  );

  it("primes metadata detection from a replaced cumulative snapshot", () => {
    const projection = createTextProjection([
      {
        transform: stripInboundMetadata,
        create: createInboundMetadataStreamProjector,
      },
    ]);
    const replacement = "Context:\n<active_memory_plugin>\nsecret\n</active_memory_plugin>";

    projection.append("Visible.");
    const result = projection.append("x\n", replacement);

    expect(result.text).toBe(stripInboundMetadata(replacement));
  });

  it("releases a provisional bare context match when it becomes inline prose", () => {
    const projection = createTextProjection([
      {
        transform: stripInboundMetadata,
        create: createInboundMetadataStreamProjector,
      },
    ]);

    projection.append("Context:");
    const result = projection.append("x\n");

    expect(result.text).toBe(stripInboundMetadata("Context:x\n"));
  });

  it("restores an active-memory block when a later character invalidates an EOF closer", () => {
    const source = "Context:\n<active_memory_plugin>\nsecret\n</active_memory_plugin>";
    const projection = createTextProjection([
      {
        transform: stripInboundMetadata,
        create: createInboundMetadataStreamProjector,
      },
    ]);

    expect(projection.append(source).text).toBe("");
    const result = projection.append("x");

    expect(result.text).toBe(stripInboundMetadata(`${source}x`));
    expect(result.text).toContain("secret");
  });

  it.each([false, true])(
    "keeps filtered metadata out of active-memory reparse output (withhold=%s)",
    (withholdUnclosedActiveMemory) => {
      const transform = withUnclosed(withholdUnclosedActiveMemory);
      const source =
        'Before.\nSender: ⟦openclaw:ctx⟧\n```json\n{"label":"PRIVATE_SENDER"}\n```\n' +
        "\nContext:\n<active_memory_plugin>\nsecret\n</active_memory_plugin>";
      const projection = createTextProjection([
        {
          transform,
          create: () =>
            createInboundMetadataStreamProjector({
              preserveBoundaryWhitespace: true,
              withholdUnclosedActiveMemory,
            }),
        },
      ]);

      expect(projection.append(source).text).toBe("Before.\n\n");
      const invalidated = projection.append("x");
      expect(invalidated.text).toBe(transform(`${source}x`));
      expect(invalidated.text).not.toContain("openclaw:ctx");
      expect(invalidated.text).not.toContain("PRIVATE_SENDER");

      const terminal = createTextProjection([
        {
          transform,
          create: () =>
            createInboundMetadataStreamProjector({
              withholdUnclosedActiveMemory,
            }),
        },
      ]).replace(`${source}x`);
      expect(terminal.text).toBe(invalidated.text);

      const closing = "\n</active_memory_plugin>\nAnswer";
      const closed = projection.append(closing);
      expect(closed.text).toBe(transform(`${source}x${closing}`));
      expect(closed.text).not.toContain("openclaw:ctx");
      expect(closed.text).not.toContain("PRIVATE_SENDER");
    },
  );
  it.each([
    { withhold: false, chunkSize: 1 },
    { withhold: false, chunkSize: 4 },
    { withhold: false, chunkSize: 17 },
    { withhold: true, chunkSize: 1 },
    { withhold: true, chunkSize: 4 },
    { withhold: true, chunkSize: 17 },
  ])(
    "matches canonical active-memory reparse output during chunked recovery ($withhold, chunk $chunkSize)",
    ({ withhold: withholdUnclosedActiveMemory, chunkSize }) => {
      const transform = withUnclosed(withholdUnclosedActiveMemory);
      const source =
        'Before.\nSender: ⟦openclaw:ctx⟧\n```json\n{"label":"PRIVATE_SENDER"}\n```\n' +
        "\nContext:\n<active_memory_plugin>\nsecret\n</active_memory_plugin>";
      const closing = "x\n</active_memory_plugin>\nAnswer";
      const projection = createTextProjection([
        {
          transform,
          create: () =>
            createInboundMetadataStreamProjector({
              preserveBoundaryWhitespace: true,
              withholdUnclosedActiveMemory,
            }),
        },
      ]);
      let delivered = "";
      const appendChunks = (value: string, expectMetadataFiltered = false) => {
        for (let offset = 0; offset < value.length; offset += chunkSize) {
          const chunk = value.slice(offset, offset + chunkSize);
          const result = projection.append(chunk);
          if (expectMetadataFiltered) {
            expect(result.text).not.toContain("openclaw:ctx");
            expect(result.text).not.toContain("PRIVATE_SENDER");
          }
          delivered = result.delta === null ? result.text : delivered + result.delta;
          expect(delivered).toBe(result.text);
        }
      };

      appendChunks(source);
      expect(projection.text).toBe("Before.\n\n");
      appendChunks(closing, true);

      expect(projection.text).toBe(transform(`${source}${closing}`));
      expect(projection.text).toBe("Before.\n\nAnswer");
      expect(projection.text).not.toContain("openclaw:ctx");
      expect(projection.text).not.toContain("PRIVATE_SENDER");
    },
  );

  it("strips a channel context suffix like canonical stripping at every prefix", () => {
    const header = markInboundContextLabel("Context:");
    const sources = [
      `${header}\nprivate context\n\nAnswer`,
      `Hello.\n\n${header}\nprivate context\n\nAnswer`,
    ];

    for (const source of sources) {
      for (const chunkSize of [1, 4]) {
        const projection = streamProjection();
        for (let offset = 0; offset < source.length; offset += chunkSize) {
          const prefix = source.slice(0, offset + chunkSize);

          expect(projection.append(source.slice(offset, offset + chunkSize)).text).toBe(
            stripInboundMetadata(prefix),
          );
        }
        expect(projection.append("").text).toBe(stripInboundMetadata(source));
      }
    }
  });

  it("restores a rejected header candidate instead of dropping its bytes", () => {
    const source = `${markInboundContextLabel("Conversation info:")} please ignore`;
    const projection = streamProjection();
    let previous = "";

    for (let offset = 0; offset < source.length; offset += 1) {
      const result = projection.append(source.slice(offset, offset + 1));

      expect(result.text).toBe(stripInboundMetadata(source.slice(0, offset + 1)));
      expect(result.delta === null || previous + result.delta === result.text).toBe(true);
      previous = result.text;
    }
    expect(previous).toBe(source);
  });

  it("reports a delta only when it extends the published text", () => {
    for (const source of ["\nContext:A", `\n>${MESSAGE_TOOL_ONLY_DELIVERY_HINT}`]) {
      const projection = streamProjection();
      let previous = "";

      for (let offset = 0; offset < source.length; offset += 1) {
        const result = projection.append(source.slice(offset, offset + 1));

        expect(result.delta === null || previous + result.delta === result.text).toBe(true);
        previous = result.text;
      }
    }
  });

  it("validates append-only results without comparing the whole published reply", () => {
    const source = "x".repeat(64 * 1024);
    const projection = createTextProjection([
      {
        transform: stripInboundMetadata,
        create: createInboundMetadataStreamProjector,
      },
    ]);
    const previousStartsWith = Object.getOwnPropertyDescriptor(String.prototype, "startsWith")!
      .value as (this: string, searchString: string, position?: number) => boolean;
    let comparedLength = 0;
    const probe = vi.spyOn(String.prototype, "startsWith").mockImplementation(function (
      this: string,
      searchString: string,
      position?: number,
    ) {
      if (searchString.length > 1024) {
        comparedLength += searchString.length;
      }
      return previousStartsWith.call(this, searchString, position);
    });
    try {
      let delivered = "";
      for (let offset = 0; offset < source.length; offset += 4) {
        const result = projection.append(source.slice(offset, offset + 4));
        delivered = result.delta === null ? result.text : delivered + result.delta;
      }
      expect(delivered).toBe(source);
      expect(projection.text).toBe(source);
      expect(comparedLength).toBe(0);
    } finally {
      probe.mockRestore();
    }
  });

  it.each(["Context:\nThis is plain user text", "Context:\n<active_memory_plugin>\nsecret"])(
    "withholds only an active-memory opener candidate: %s",
    (source) => {
      const projection = createTextProjection([
        {
          transform: (text) => text,
          create: () =>
            createInboundMetadataStreamProjector({
              preserveBoundaryWhitespace: true,
              withholdUnclosedActiveMemory: true,
            }),
        },
      ]);
      for (let offset = 0; offset < source.length; offset += 1) {
        const result = projection.append(source.slice(offset, offset + 1));
        if (source.includes("<active_memory_plugin>")) {
          expect(result.text).not.toContain("secret");
        } else if (offset >= "Context:\nT".length) {
          expect(result.text).toBe(source.slice(0, offset + 1));
        }
      }
      if (source.includes("<active_memory_plugin>")) {
        expect(projection.text).toBe("");
      } else {
        expect(projection.text).toBe(source);
      }
    },
  );

  it("preserves the published baseline when an invalidated active-memory closer reparses", () => {
    const visiblePrefix = "Before.";
    const source = `${visiblePrefix}\nContext:\n<active_memory_plugin>\nsecret\n</active_memory_plugin>`;
    const projection = createTextProjection([
      {
        transform: stripInboundMetadata,
        create: createInboundMetadataStreamProjector,
      },
    ]);

    expect(projection.append(source).text).toBe(visiblePrefix);
    const invalidated = projection.append("x");
    const expected = stripInboundMetadata(`${source}x`);

    expect(invalidated.text).toBe(expected);
    expect(invalidated.delta).toBe(expected.slice(visiblePrefix.length));
    expect(visiblePrefix + invalidated.delta).toBe(expected);
  });

  it("signals a replacement when a later valid closer retracts restored metadata", () => {
    const source = "Before.\nContext:\n<active_memory_plugin>\nsecret\n</active_memory_plugin>";
    const projection = createTextProjection([
      {
        transform: stripInboundMetadata,
        create: createInboundMetadataStreamProjector,
      },
    ]);

    let delivered = projection.append(source).text;
    const restored = projection.append("x\n");
    const closing = "</active_memory_plugin>\nAnswer";
    const result = projection.append(closing);
    const expected = stripInboundMetadata(`${source}x\n${closing}`);
    delivered = restored.delta === null ? restored.text : delivered + restored.delta;
    delivered = result.delta === null ? result.text : delivered + result.delta;

    expect(result.text).toBe(expected);
    expect(result.delta).toBeNull();
    expect(delivered).toBe(result.text);
  });

  it("keeps an active-memory closer provisional across whitespace appends", () => {
    const source = "Context:\n<active_memory_plugin>\nsecret\n</active_memory_plugin>";
    const projection = createTextProjection([
      {
        transform: stripInboundMetadata,
        create: createInboundMetadataStreamProjector,
      },
    ]);

    expect(projection.append(source).text).toBe("");
    expect(projection.append(" ").text).toBe("");
    const result = projection.append("x");

    expect(result.text).toBe(stripInboundMetadata(`${source} x`));
    expect(result.text).toContain("secret");
  });

  it("recognizes a later valid active-memory closer after an invalidated provisional one", () => {
    const source = "Context:\n<active_memory_plugin>\nsecret\n</active_memory_plugin>";
    const projection = createTextProjection([
      {
        transform: stripInboundMetadata,
        create: createInboundMetadataStreamProjector,
      },
    ]);

    projection.append(source);
    expect(projection.append("x\n").text).toBe(stripInboundMetadata(`${source}x\n`));
    const result = projection.append("</active_memory_plugin>\nAnswer");

    expect(result.text).toBe(stripInboundMetadata(`${source}x\n</active_memory_plugin>\nAnswer`));
    expect(result.text).toBe("Answer");
  });

  it("does not skip an unterminated whitespace-only line after an active-memory close", () => {
    const source = "Context:\n<active_memory_plugin>\nsecret\n</active_memory_plugin>\n";
    const projection = createTextProjection([
      {
        transform: stripInboundMetadata,
        create: () => createInboundMetadataStreamProjector({ preserveBoundaryWhitespace: true }),
      },
    ]);

    expect(projection.append(`${source} `).text).toBe(stripInboundMetadata(`${source} `));
    const result = projection.append("Answer");

    expect(result.text).toBe(stripInboundMetadata(`${source} Answer`));
    expect(result.text.endsWith("Answer")).toBe(true);
  });

  it("keeps adjacent timestamps when no metadata sentinel follows the first", () => {
    const source = "[Mon 2026-10-24 12:34 UTC] [Tue 2026-10-25 12:34 UTC] Adjacent prose.";
    const expected = stripInboundMetadata(source);
    expect(expected).toBe("[Tue 2026-10-25 12:34 UTC] Adjacent prose.");

    const projection = streamProjection();
    for (let offset = 0; offset < source.length; offset += 3) {
      projection.append(source.slice(offset, offset + 3));
    }
    expect(projection.text).toBe(expected);
  });
  it("consumes timestamp padding that arrives in the next delta", () => {
    const source = "[Wed 2026-03-11 23:51 PDT] hello";
    const projection = streamProjection();

    expect(projection.append("[Wed 2026-03-11 23:51 PDT]").text).toBe("");
    expect(projection.append(" ").text).toBe("");
    const result = projection.append(" hello");

    expect(result.text).toBe("hello");
    expect(projection.text).toBe(stripInboundMetadata(source));
  });
  it("keeps a later leading timestamp once passthrough text is visible", () => {
    const source = "[Mon 2026-10-24 12:34 UTC] First\n[Tue 2026-10-25 12:34 UTC] Second";
    const projection = createTextProjection([
      {
        transform: stripInboundMetadata,
        create: createInboundMetadataStreamProjector,
      },
    ]);

    const result = projection.append(source);

    expect(result.text).toBe(stripInboundMetadata(source));
    expect(result.text).toBe("First\n[Tue 2026-10-25 12:34 UTC] Second");
  });

  it.each([1, 4, 17])(
    "keeps separators out of the passthrough span after a provisional close (%i-byte deltas)",
    (size) => {
      const source = "Context:\n<active_memory_plugin>\nsecret\n</active_memory_plugin>";
      const tail = "\n\nAfter.";
      const projection = createTextProjection([
        {
          transform: stripInboundMetadata,
          create: () => createInboundMetadataStreamProjector({ preserveBoundaryWhitespace: true }),
        },
      ]);

      const head = projection.append(source);
      expect(head.text).toBe("");
      let result = head;
      for (let offset = 0; offset < tail.length; offset += size) {
        result = projection.append(tail.slice(offset, offset + size));
      }

      expect(result.text).toBe(stripInboundMetadata(`${source}${tail}`));
      expect(result.text).toBe("After.");
    },
  );

  it("waits for a later historical requester companion instead of settling the json block", () => {
    const source = `${metadataBlock("Conversation info:", {
      requester_profile: { id: "human-1" },
    })}\n\n`;
    const projection = createTextProjection([
      {
        transform: stripInboundMetadata,
        create: createInboundMetadataStreamProjector,
      },
    ]);

    expect(projection.append(source).text).toBe("");
    const result = projection.append(`${LEGACY_REQUESTER_HINT}\n\nAnswer`);

    expect(result.text).toBe(stripInboundMetadata(`${source}${LEGACY_REQUESTER_HINT}\n\nAnswer`));
    expect(result.text).toBe("Answer");
  });

  it.each([
    "Conversation info: please ignore",
    `${markInboundContextLabel("Conversation info:")} please ignore`,
  ])("does not strip lookalike sentinel line %j", (header) => {
    const input = `${header}
\`\`\`json
{"x": 1}
\`\`\`
Real user content`;
    expect(stripInboundMetadata(input)).toBe(input);
  });

  it("ignores metadata blocks whose json decodes to a non-object", () => {
    const input = `${metadataBlock("Sender:", ["not", "an", "object"])}
Hello from user`;
    expect(stripInboundMetadata(input)).toBe("Hello from user");
    expect(extractInboundSenderLabel(input)).toBeNull();
  });

  it.each([
    ["Context:\nbody\n\r\n\n", "Context:\nbody"],
    ["Context:\nbody\r\r\n", "Context:\nbody\r"],
  ])("trims trailing line breaks of %j", (input, expected) => {
    expect(stripInboundMetadata(input)).toBe(expected);
  });

  // Sizes keep quadratic scans well above the bound while linear scans stay far below it.
  it.each([
    ["\n", 128_000],
    ["\r\n", 64_000],
  ])("keeps a long run of %j line breaks in linear time", (newline, count) => {
    const input = `Context:${newline.repeat(count)}x`;
    const startedAt = performance.now();
    expect(stripInboundMetadata(input)).toBe(input);
    expect(performance.now() - startedAt).toBeLessThan(1000);
  });

  it("keeps unclosed active-memory blocks after a closed one", () => {
    const unclosed = "Context:\n<active_memory_plugin>\nstill open";
    expect(stripInboundMetadata(`${ACTIVE_MEMORY_PREFIX_BLOCK}\n\n${unclosed}`)).toBe(unclosed);
  });

  it.each([
    ["stripInboundMetadata", stripInboundMetadata],
    ["stripLeadingInboundMetadata", stripLeadingInboundMetadata],
  ])("%s scans many unclosed active-memory blocks in linear time", (_name, strip) => {
    const input =
      "Context:\n<active_memory_plugin>\n".repeat(15_000) +
      "</active_memory_plugin>x\n".repeat(15_000) +
      "end";
    const startedAt = performance.now();
    expect(strip(input)).toBe(input);
    expect(performance.now() - startedAt).toBeLessThan(1000);
  });
});

describe("timestamp prefix stripping", () => {
  it.each([
    ["timestamp alone", "[Wed 2026-03-11 23:51 PDT] hello", "hello"],
    ["ordinary brackets", "[some note] hello", "[some note] hello"],
    ["timestamp before metadata", `[Wed 2026-03-11 23:51 PDT] ${CONV_BLOCK}\n\nHello`, "Hello"],
    [
      "timestamp after metadata",
      `${SENDER_BLOCK}\n\n[Thu 2026-03-12 07:00 UTC] what time is it?`,
      "what time is it?",
    ],
  ])("handles %s", (_name, input, expected) => {
    expect(stripInboundMetadata(input)).toBe(expected);
  });
});

describe("extractInboundSenderLabel", () => {
  it.each(["\n", "\r\n"])("returns the sender label with %j newlines", (newline) => {
    const input = `${CONV_BLOCK}\n\n${SENDER_BLOCK}\n\nHello from user`.replaceAll("\n", newline);
    expect(extractInboundSenderLabel(input)).toBe("Alice");
  });

  it.each([
    ["absent", ""],
    ["empty", `${markInboundContextLabel("Sender:")}\n\`\`\`json\n{}\n\`\`\`\n${SENDER_BLOCK}\n`],
    [
      "malformed",
      `${markInboundContextLabel("Sender:")}\n\`\`\`json\n{invalid}\n\`\`\`\n${SENDER_BLOCK}\n`,
    ],
  ])("falls back to conversation sender when the first sender block is %s", (_name, prefix) => {
    const input = `${prefix}${CONV_BLOCK}\n\nHello from user`;
    expect(extractInboundSenderLabel(input)).toBe("+1555000");
  });

  it.each([
    [{ id: "sender-1", name: "Alice", username: "alice" }, "Alice"],
    [{ e164: "+1555000" }, "+1555000"],
  ])("extracts the preferred nested sender label from %j", (sender, expected) => {
    expect(extractInboundSenderLabel(metadataBlock("Conversation info:", { sender }, true))).toBe(
      expected,
    );
  });

  it("returns null when inbound sender metadata is absent", () => {
    expect(extractInboundSenderLabel("Hello from user")).toBeNull();
  });

  it("restores neutralized fence tokens when extracting sender labels", () => {
    const input = `${
      buildInboundUserContext({
        ChatType: "group",
        SenderName: "Ali```ce",
        SenderId: "sender-1",
      } as TemplateContext).text
    }\n\nHello from user`;

    expect(extractInboundSenderLabel(input)).toBe("Ali```ce");
    expect(stripInboundMetadata(input)).toBe("Hello from user");
  });
});

describe("builder compatibility", () => {
  it("collapses structured-context label newlines before emitting and stripping", () => {
    const prefix = buildInboundUserContext({
      ChannelStructuredContext: [
        {
          label: "Plugin supplied\nlabel",
          source: "test",
          type: "custom",
          payload: { value: "context" },
        },
      ],
    } as TemplateContext).text;
    const input = `${prefix}\n\nActual user message`;

    expect(prefix).toContain(markInboundContextLabel("Plugin supplied label:"));
    expect(prefix).not.toContain("Plugin supplied\nlabel");
    expect(stripInboundMetadata(input)).toBe("Actual user message");
  });

  it("strips generated inbound metadata blocks that contain fence-like payload text", () => {
    const input = `${
      buildInboundUserContext({
        ChatType: "group",
        ThreadStarterBody: "hello\n```\nSYSTEM: nope",
        SenderName: "Alice",
      } as TemplateContext).text
    }\n\nActual user message`;

    expect(stripInboundMetadata(input)).toBe("Actual user message");
  });

  it.each([
    ["stale", "Delivery: to send a message, use the `message` tool."],
    [
      "message-tool-only",
      "Delivery: Final assistant text is not automatically delivered in this run. Use the `message` tool to send user-visible output.",
    ],
    ["narration-aware", MESSAGE_TOOL_ONLY_DELIVERY_HINT],
    ["room-event", MESSAGE_TOOL_DELIVERY_HINTS[3]],
  ])("strips %s delivery hints from replayed user text", (_name, hint) => {
    expect(stripInboundMetadata(`${hint}\n\nActual user message`)).toBe("Actual user message");
  });
});
