import { describe, expect, it } from "vitest";
import {
  getReplyPayloadMetadata,
  setReplyPayloadMetadata,
} from "../../../auto-reply/reply-payload.js";
import {
  getCoreTtsAttemptResultMediaUrls,
  markCoreTtsAttemptResult,
} from "../../tools/tts-tool-result-provenance.js";
import { buildEmbeddedRunPayloads } from "./payloads.js";
import {
  createPendingToolMediaCarry,
  mergeAttemptToolMediaPayloads,
} from "./tool-media-payloads.js";

const imageUrl = "https://example.test/image.png";
const voiceBatch = {
  toolMediaUrls: ["/tmp/voice.opus"],
  toolAudioAsVoice: true,
  toolTrustedLocalMedia: true,
};
type Payload = NonNullable<ReturnType<typeof mergeAttemptToolMediaPayloads>>[number];
type MergeParams = Parameters<typeof mergeAttemptToolMediaPayloads>[0];
function media(url: string | string[], fields: Partial<Payload> = {}): Payload {
  const urls = typeof url === "string" ? [url] : url;
  return { mediaUrls: urls, mediaUrl: urls[0], ...fields };
}
const voicePayload = media("/tmp/voice.opus", {
  audioAsVoice: true,
  trustedLocalMedia: true,
});
const generatedPayload = media("/tmp/generated.png", {
  audioAsVoice: undefined,
  trustedLocalMedia: undefined,
});
function pending(...batches: MergeParams[]) {
  const carry = createPendingToolMediaCarry();
  batches.forEach((batch) => carry.capture(batch));
  return carry;
}
function mergeForMessageTool(params: MergeParams) {
  return (
    mergeAttemptToolMediaPayloads({ ...params, sourceReplyDeliveryMode: "message_tool_only" }) ?? []
  );
}
function expectSuppressionDelivery(payload: Parameters<typeof getReplyPayloadMetadata>[0] = {}) {
  expect(getReplyPayloadMetadata(payload)).toMatchObject({
    deliverDespiteSourceReplySuppression: true,
  });
}
function expectOwned(payload: Payload | undefined) {
  expect(payload).toEqual(generatedPayload);
  expectSuppressionDelivery(payload);
}
function expectUnmarked(payload: Payload | undefined, expected: Payload) {
  expect(payload).toEqual(expected);
  expect(getReplyPayloadMetadata(payload ?? {})).toBeUndefined();
}
function merge(
  toolMediaUrls: string[],
  payloads?: Payload[],
  options: Omit<MergeParams, "toolMediaUrls" | "payloads"> = {},
) {
  return mergeAttemptToolMediaPayloads({ toolMediaUrls, payloads, ...options }) ?? [];
}

describe("mergeAttemptToolMediaPayloads", () => {
  it("attaches tool media to the first visible reply", () => {
    const reasoning = { text: "thinking", isReasoning: true };
    const urls: [string, string] = ["/tmp/a.png", "/tmp/b.opus"];
    const metadata = { assistantMessageIndex: 7, deliverDespiteSourceReplySuppression: true };
    const reply = setReplyPayloadMetadata({ text: "done", mediaUrls: [urls[0]] }, metadata);
    const output = merge(urls, [reasoning, reply], {
      toolAudioAsVoice: true,
      toolTrustedLocalMedia: true,
    });
    expect(output).toEqual([
      reasoning,
      media(urls, { text: "done", audioAsVoice: true, trustedLocalMedia: true }),
    ]);
    expect(getReplyPayloadMetadata(output[1]!)).toEqual(metadata);
  });

  it.each([
    { kind: "tool-error", flags: { isError: true } },
    { kind: "reasoning", flags: { isReasoning: true } },
  ])("keeps all generated media separate from a $kind payload", ({ flags }) => {
    const payload = { text: "Referenced ![image](/tmp/generated.png)", ...flags };
    const urls = ["/tmp/generated.png", "/tmp/alternate.png"];
    expect(merge(urls, [payload], { toolAudioAsVoice: true })).toEqual([
      payload,
      media(urls, { audioAsVoice: true }),
    ]);
  });

  it("delivers contract-owned tool media without private source text", () => {
    const [privateReply, mediaReply] = mergeForMessageTool({
      ...voiceBatch,
      payloads: [{ text: "PRIVATE_FINAL_83636_MUST_NOT_APPEAR" }],
      toolAutoDeliveryMediaUrls: voiceBatch.toolMediaUrls,
    });

    expectUnmarked(privateReply, { text: "PRIVATE_FINAL_83636_MUST_NOT_APPEAR" });
    expect(mediaReply).toEqual(voicePayload);
    expectSuppressionDelivery(mediaReply);
  });

  it.each([
    { name: "unmatched host provenance", text: undefined, host: ["/tmp/forged.png"] },
    { name: "text without host provenance", text: "hidden final", host: undefined },
  ])("does not grant suppression delivery to $name", ({ text, host }) => {
    const [reply] = mergeForMessageTool({
      payloads: text ? [{ text }] : undefined,
      toolMediaUrls: ["/tmp/generated.png"],
      hostOwnedToolMediaUrls: host,
    });
    expectUnmarked(reply, media("/tmp/generated.png", text ? { text } : {}));
  });

  it.each([
    { name: "generic media", text: undefined, generic: true },
    { name: "suppressed text", text: "Done", generic: false },
    { name: "generic media and text", text: "Done", generic: true },
  ])("splits host-owned media from $name", ({ text, generic }) => {
    const payloads = text ? [{ text }] : undefined;
    const [reply, owned] = mergeForMessageTool({
      payloads,
      toolMediaUrls: generic ? ["/tmp/reply.opus", "/tmp/generated.png"] : ["/tmp/generated.png"],
      hostOwnedToolMediaUrls: ["/tmp/generated.png"],
      toolAudioAsVoice: generic || undefined,
    });
    expectUnmarked(
      reply,
      generic
        ? media("/tmp/reply.opus", { ...(text ? { text } : {}), audioAsVoice: true })
        : { text },
    );
    expectOwned(owned);
  });

  it("uses exact structured Markdown references to select tool media", () => {
    const selected = "/root/.openclaw/media/tool-image-generation/our-agent-soviet-meme.png";
    const unselected = "/root/.openclaw/media/tool-image-generation/alternate.png";
    const visibleReply = setReplyPayloadMetadata(
      { text: `Our agent.\n\n![Our Agent meme](${selected})` },
      { assistantMessageIndex: 7 },
    );

    const [reply] = merge([selected, unselected], [visibleReply], { toolTrustedLocalMedia: true });
    expect(reply).toEqual(media(selected, { text: "Our agent.", trustedLocalMedia: true }));
    expect(getReplyPayloadMetadata(reply ?? {})).toEqual({ assistantMessageIndex: 7 });
    expect(merge([selected, unselected], [{ ...visibleReply, isCommentary: true }])).toEqual([
      { text: "Our agent.", isCommentary: true },
      media(selected),
    ]);
  });

  it.each([
    { name: "tool-only", reply: { text: "Done." }, expected: { text: "Done." } },
    {
      name: "attached",
      reply: media("/tmp/chart.png", { text: "Done." }),
      expected: media("/tmp/chart.png", { text: "Done.", trustedLocalMedia: true }),
    },
    {
      name: "single",
      reply: { text: "Done.", mediaUrl: "/tmp/chart.png" },
      expected: media("/tmp/chart.png", { text: "Done.", trustedLocalMedia: true }),
    },
    {
      name: "listed",
      reply: { text: "Done.", mediaUrls: ["/tmp/chart.png"] },
      expected: media("/tmp/chart.png", { text: "Done.", trustedLocalMedia: true }),
    },
    {
      name: "referenced",
      reply: { text: "Done.\n\n![Chart](/tmp/chart.png)" },
      expected: media("/tmp/chart.png", { text: "Done.", trustedLocalMedia: true }),
    },
    {
      name: "directive",
      reply: { text: "Done.\nMEDIA:/tmp/chart.png" },
      expected: media("/tmp/chart.png", {
        text: "Done.\nMEDIA:/tmp/chart.png",
        trustedLocalMedia: true,
      }),
    },
    {
      name: "spoken",
      reply: { text: "Done." },
      spoken: ["/tmp/chart.png"],
      expected: media("/tmp/chart.png", { text: "Done.", trustedLocalMedia: true }),
    },
  ])("keeps only $name media the answer selected", ({ reply, spoken, expected }) => {
    const batch = {
      toolMediaUrls: ["/tmp/chart.png", "/tmp/diagnostic.png"],
      toolTrustedLocalMedia: true,
    };
    const note = { text: "Checking.\nMEDIA:/tmp/diagnostic.png", isCommentary: true };
    const prior = setReplyPayloadMetadata(
      { text: "Earlier.\n![old](/tmp/diagnostic.png)" },
      { precedingInputAnswer: true },
    );
    const answer = {
      payloads: [note, prior, reply],
      toolAutoDeliveryMediaUrls: spoken,
      finalAnswerOnly: true,
    };
    for (const allowImplicitToolMedia of [undefined, false]) {
      expect(
        mergeAttemptToolMediaPayloads({ ...batch, ...answer, allowImplicitToolMedia }),
      ).toEqual([note, prior, expected]);
      const carried =
        pending(batch).merge({
          ...answer,
          allowImplicitToolMedia,
          toolAutoDeliveryMediaUrls: undefined,
        }) ?? [];
      expect(carried.flatMap((payload) => payload.mediaUrls ?? [])).toEqual(
        spoken || !("mediaUrls" in expected) ? [] : expected.mediaUrls,
      );
    }
  });

  it.each([{ generated: [] }, { generated: [imageUrl] }])(
    "keeps a separate explicit file outside tool trust ($generated)",
    ({ generated }) => {
      const [reply] = merge(generated, [media("/tmp/explicit.png", { text: "Ready." })], {
        toolTrustedLocalMedia: true,
      });
      expect(reply?.trustedLocalMedia).toBeFalsy();
    },
  );

  it.each([undefined, [{ text: "Ready.", mediaUrls: ["/tmp/explicit.png"] }]])(
    "remembers which file a tool created when another tool returned a web image",
    (payloads) => {
      const [voice] = voiceBatch.toolMediaUrls;
      const batch = { toolMediaUrls: [voice!, imageUrl], toolCreatedMediaUrls: [voice!] };
      for (const replies of [
        mergeAttemptToolMediaPayloads({ ...batch, payloads }) ?? [],
        pending(batch).merge({ payloads }) ?? [],
      ]) {
        const owner = replies.find((reply) => reply.mediaUrls?.includes(voice!));
        expect(owner?.trustedLocalMedia).toBeFalsy();
        expect(
          replies.map((reply) => getReplyPayloadMetadata(reply)?.toolCreatedMediaUrls),
        ).toEqual(replies.map((reply) => (reply === owner ? [voice] : undefined)));
      }
    },
  );

  it("keeps unmatched local Markdown visible without selecting it", () => {
    const input = "Caption\n\n![not tool media](/tmp/unrelated.png)";

    expect(merge(["/tmp/pending.png"], [{ text: input }])).toEqual([
      media("/tmp/pending.png", { text: input }),
    ]);
  });
});

describe("pending tool media carry", () => {
  it("keeps the voice setting with its source on a standalone attachment", async () => {
    const { filterMessagingToolMediaDuplicates } =
      await import("../../../auto-reply/reply/reply-payloads-dedupe.js");
    const voice = voiceBatch.toolMediaUrls[0]!;
    const recording = "/tmp/recording.mp3";
    const carry = pending({
      ...voiceBatch,
      toolVoiceMediaUrls: [voice],
      toolMediaUrls: [voice, recording],
    });
    const payloads = carry.merge({ payloads: [media(imageUrl, { text: "Ready." })] }) ?? [];
    expect(payloads[1]?.audioAsVoice).toBe(true);
    const [, audio] = filterMessagingToolMediaDuplicates({ payloads, sentMediaUrls: [voice] });
    expect(audio?.mediaUrls).toEqual([recording]);
    expect(audio?.audioAsVoice).toBeFalsy();
  });

  it("deduplicates the same artifact across origins without merging their flags", () => {
    const generic = { toolMediaUrls: voiceBatch.toolMediaUrls };
    const carry = pending(voiceBatch, generic);
    expect(carry.merge(generic)).toEqual([voicePayload]);
  });

  it("keeps every generic batch out of a source reply transcript mirror", () => {
    const carry = pending(
      { toolMediaUrls: ["/tmp/first.png"] },
      { toolMediaUrls: ["/tmp/second.png"] },
    );
    const metadata = {
      sourceReplyTranscriptMirror: { sessionKey: "agent:main", text: "already sent" },
      deliverDespiteSourceReplySuppression: true,
    };
    const sourceReply = setReplyPayloadMetadata({ text: "already sent" }, metadata);
    const output = carry.merge({
      payloads: [sourceReply],
      toolMediaUrls: ["/tmp/third.png"],
      sourceReplyDeliveryMode: "message_tool_only",
    });
    expect(output).toEqual([sourceReply]);
    expect(getReplyPayloadMetadata(output?.[0] ?? {})).toMatchObject({
      sourceReplyTranscriptMirror: { sessionKey: "agent:main", text: "already sent" },
      deliverDespiteSourceReplySuppression: true,
    });
  });

  it("keeps media-only assistant provenance on the surviving normalized payload", async () => {
    const { normalizeReplyPayloadOutcome } =
      await import("../../../auto-reply/reply/normalize-reply.js");
    const mediaUrl = "https://example.test/result.png";
    const carry = pending({ toolMediaUrls: [mediaUrl], toolTrustedLocalMedia: true });
    const metadata = {
      assistantMessageIndex: 7,
      assistantTranscriptOwned: true,
      assistantTranscriptIdempotencyKey: "owned-assistant",
    };
    const payloads = buildEmbeddedRunPayloads({
      assistantTexts: [`MEDIA:${mediaUrl}`],
      ...metadata,
      lastAssistant: undefined,
      sessionKey: "agent:main",
      toolResultFormat: "markdown",
    });
    const expectedMetadata = getReplyPayloadMetadata(payloads[0]!);
    expect(expectedMetadata).toMatchObject({
      ...metadata,
      assistantTranscriptMediaUrls: [mediaUrl],
    });
    const output = carry.merge({ payloads }) ?? [];
    const delivered = output.flatMap((payload) => {
      const normalized = normalizeReplyPayloadOutcome(payload);
      return normalized.kind === "deliver" ? [normalized.payload] : [];
    });
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.mediaUrls).toEqual([mediaUrl]);
    expect(getReplyPayloadMetadata(delivered[0]!)).toEqual(expectedMetadata);
  });

  it("keeps a shared assistant artifact only in its proven source batch", () => {
    const carry = pending(voiceBatch);
    const final = setReplyPayloadMetadata(
      {
        text: "Done",
        mediaUrl: "/tmp/voice.opus",
        mediaUrls: ["/tmp/voice.opus", imageUrl],
      },
      { assistantMessageIndex: 7 },
    );
    const output = carry.merge({ payloads: [final] });
    expect(output).toEqual([{ text: "Done", mediaUrls: [imageUrl] }, voicePayload]);
    expect(getReplyPayloadMetadata(output?.[0] ?? {})).toEqual({ assistantMessageIndex: 7 });
  });

  it("does not promote final assistant media with a carried batch's trust or voice flags", () => {
    const carry = pending(voiceBatch);
    const final = { text: "Done", mediaUrls: [imageUrl] };
    expect(carry.merge({ payloads: [final] })).toEqual([final, voicePayload]);
  });

  it.each([false, true])(
    "preserves origin trust and voice with final selection %s",
    (selectImage) => {
      const carry = pending(voiceBatch, { toolMediaUrls: [imageUrl] });
      const params = {
        payloads: [{ text: selectImage ? `Selected ![image](${imageUrl})` : "Done" }],
      };
      const expected = selectImage
        ? [media(imageUrl, { text: "Selected" })]
        : [{ text: "Done", ...voicePayload }, media(imageUrl)];
      expect(carry.merge(params)).toEqual(expected);
      expect(carry.merge(params)).toEqual(expected);
      carry.clear();
      expect(carry.merge(params)).toBe(params.payloads);
    },
  );
});

describe.each(["current", "carried"] as const)("explicit %s tool media", (source) => {
  const mergeExplicit = (params: MergeParams) => {
    if (source === "current") {
      return mergeAttemptToolMediaPayloads({ ...params, allowImplicitToolMedia: false }) ?? [];
    }
    const { payloads, sourceReplyDeliveryMode, ...batch } = params;
    return (
      pending(batch).merge({ payloads, sourceReplyDeliveryMode, allowImplicitToolMedia: false }) ??
      []
    );
  };

  it.each<{ name: string; input: MergeParams; expected: Payload[] }>([
    {
      name: "unselected files without a reply",
      input: { ...voiceBatch, toolMediaUrls: [imageUrl] },
      expected: [],
    },
    {
      name: "unselected files beside waiting commentary",
      input: { toolMediaUrls: [imageUrl], payloads: [{ text: "Waiting.", isCommentary: true }] },
      expected: [{ text: "Waiting.", isCommentary: true }],
    },
    {
      name: "one selected image, separate from waiting commentary",
      input: {
        toolMediaUrls: [imageUrl, "https://example.test/unused.png"],
        payloads: [{ text: `Waiting.\n![chosen](${imageUrl})`, isCommentary: true }],
      },
      expected: [{ text: "Waiting.", isCommentary: true }, media(imageUrl)],
    },
    {
      name: "an explicit structured attachment without promoting another file",
      input: {
        toolMediaUrls: [imageUrl, "https://example.test/unused.png"],
        payloads: [media(imageUrl)],
      },
      expected: [media(imageUrl)],
    },
    {
      name: "an unrelated Markdown image without granting it tool ownership",
      input: {
        toolMediaUrls: [imageUrl],
        payloads: [{ text: "Waiting.\n![other](/tmp/other.png)", isCommentary: true }],
      },
      expected: [{ text: "Waiting.\n![other](/tmp/other.png)", isCommentary: true }],
    },
    {
      name: "only the host-owned subset without a final reply",
      input: {
        toolMediaUrls: [imageUrl, "https://example.test/unused.png"],
        hostOwnedToolMediaUrls: [imageUrl, "https://example.test/not-produced.png"],
        toolTrustedLocalMedia: true,
      },
      expected: [media(imageUrl, { trustedLocalMedia: true })],
    },
    {
      name: "explicit selection ahead of another host-owned artifact",
      input: {
        toolMediaUrls: [imageUrl, "https://example.test/unused.png"],
        hostOwnedToolMediaUrls: ["https://example.test/unused.png"],
        payloads: [{ text: `Waiting.\n![chosen](${imageUrl})`, isCommentary: true }],
      },
      expected: [{ text: "Waiting.", isCommentary: true }, media(imageUrl)],
    },
    {
      name: "selected image trust without an unrelated voice setting",
      input: {
        ...voiceBatch,
        toolMediaUrls: [imageUrl, ...voiceBatch.toolMediaUrls],
        toolVoiceMediaUrls: voiceBatch.toolMediaUrls,
        payloads: [{ text: `Waiting.\n![chosen](${imageUrl})`, isCommentary: true }],
      },
      expected: [
        { text: "Waiting.", isCommentary: true },
        media(imageUrl, { trustedLocalMedia: true }),
      ],
    },
  ])("keeps $name", ({ input, expected }) => {
    expect(mergeExplicit(input)).toEqual(expected);
  });
});

it.each([true, false])(
  "keeps carried TTS delivery only for its admitted run (same run: %s)",
  (sameRun) => {
    const operationalRunInstance = {};
    const batch = markCoreTtsAttemptResult(
      { ...voiceBatch },
      voiceBatch.toolMediaUrls,
      sameRun ? operationalRunInstance : {},
    );
    for (const finalAnswerOnly of [false, true]) {
      const output = pending(batch).merge(
        {
          allowImplicitToolMedia: false,
          finalAnswerOnly,
          sourceReplyDeliveryMode: "message_tool_only",
        },
        operationalRunInstance,
      );
      expect(output ?? []).toEqual(sameRun ? [voicePayload] : []);
      if (sameRun) {
        expectSuppressionDelivery(output?.[0]);
      }
    }
  },
);

it.each(["carried", "current"] as const)(
  "does not borrow an unmatched %s host claim for another batch's URL",
  (hostSource) => {
    const generic = { toolMediaUrls: [imageUrl] };
    const unmatched = {
      toolMediaUrls: ["https://example.test/other.png"],
      hostOwnedToolMediaUrls: [` ${imageUrl} `],
      toolTrustedLocalMedia: true,
    };
    const carry = pending(hostSource === "carried" ? unmatched : generic);
    expect(
      carry.merge({
        ...(hostSource === "current" ? unmatched : generic),
        allowImplicitToolMedia: false,
      }),
    ).toEqual([]);
  },
);

it.each(["carried", "current"] as const)(
  "keeps a valid %s host owner when another batch repeats its URL",
  (hostSource) => {
    const generic = { toolMediaUrls: [imageUrl] };
    const owned = {
      toolMediaUrls: [` ${imageUrl} `],
      hostOwnedToolMediaUrls: [imageUrl],
      toolTrustedLocalMedia: true,
    };
    const carry = pending(hostSource === "carried" ? owned : generic);
    const output = carry.merge({
      ...(hostSource === "current" ? owned : generic),
      allowImplicitToolMedia: false,
      sourceReplyDeliveryMode: "message_tool_only",
    });
    expect(output).toEqual([media(imageUrl, { trustedLocalMedia: true })]);
    expectSuppressionDelivery(output?.[0]);
  },
);

it.each([false, true])("keeps empty voice flags behind final selection (%s)", (finalAnswerOnly) => {
  const batch = { toolAudioAsVoice: true, toolTrustedLocalMedia: true };
  const payloads = [{ text: "Done." }];
  for (const allowImplicitToolMedia of [undefined, false]) {
    const params = { payloads, finalAnswerOnly, allowImplicitToolMedia };
    const expected =
      finalAnswerOnly || allowImplicitToolMedia === false
        ? payloads
        : [
            {
              text: "Done.",
              mediaUrl: undefined,
              mediaUrls: undefined,
              audioAsVoice: true,
              trustedLocalMedia: undefined,
            },
          ];
    expect(mergeAttemptToolMediaPayloads({ ...batch, ...params })).toEqual(expected);
    expect(pending(batch).merge(params)).toEqual(expected);
  }
});

it.each([false, true])(
  "does not treat created-media metadata as permission (selected: %s)",
  (selected) => {
    const created = voiceBatch.toolMediaUrls[0]!;
    const batch = { toolMediaUrls: [created, imageUrl], toolCreatedMediaUrls: [created] };
    const payloads = [{ text: "Done.", ...(selected ? { mediaUrls: [created] } : {}) }];
    for (const finalAnswerOnly of [false, true]) {
      const params = { payloads, finalAnswerOnly, allowImplicitToolMedia: false };
      for (const output of [
        mergeAttemptToolMediaPayloads({ ...batch, ...params }),
        pending(batch).merge(params),
      ]) {
        const replies = output ?? [];
        expect(replies.flatMap((reply) => reply.mediaUrls ?? [])).toEqual(
          selected ? [created] : [],
        );
        const owner = replies.find((reply) => reply.mediaUrls?.includes(created));
        expect(owner?.trustedLocalMedia).toBeFalsy();
        expect(
          replies.flatMap((reply) => getReplyPayloadMetadata(reply)?.toolCreatedMediaUrls ?? []),
        ).toEqual(selected ? [created] : []);
      }
    }
  },
);

it.each(["Markdown", "structured"] as const)(
  "keeps %s image selection with genuine TTS and host ownership",
  (presentation) => {
    const operationalRunInstance = {};
    const [voice] = voiceBatch.toolMediaUrls;
    const unused = "https://example.test/unused.png";
    const voiceAttempt = markCoreTtsAttemptResult(
      { ...voiceBatch },
      voiceBatch.toolMediaUrls,
      operationalRunInstance,
    );
    const imageAttempt = { toolMediaUrls: [imageUrl, unused], hostOwnedToolMediaUrls: [unused] };
    for (const finalAnswerOnly of [false, true]) {
      for (const allowImplicitToolMedia of [undefined, false]) {
        const payload =
          presentation === "Markdown"
            ? { text: `Done.\n![chosen](${imageUrl})` }
            : { text: "Done.", mediaUrls: [imageUrl] };
        const params = {
          payloads: [payload],
          allowImplicitToolMedia,
          finalAnswerOnly,
          sourceReplyDeliveryMode: "message_tool_only" as const,
        };
        const direct = mergeAttemptToolMediaPayloads({
          ...voiceAttempt,
          ...params,
          ...imageAttempt,
          toolTrustedLocalMedia: false,
          toolCreatedMediaUrls: voiceBatch.toolMediaUrls,
          toolMediaUrls: [imageUrl, unused, voice!],
          toolVoiceMediaUrls: voiceBatch.toolMediaUrls,
          toolAutoDeliveryMediaUrls: getCoreTtsAttemptResultMediaUrls(
            voiceAttempt,
            voiceBatch.toolMediaUrls,
            operationalRunInstance,
          ),
        });
        const carried = pending(voiceAttempt).merge(
          { ...imageAttempt, ...params },
          operationalRunInstance,
        );
        const expected =
          presentation === "structured" && !finalAnswerOnly
            ? [imageUrl, unused, voice!]
            : [imageUrl, voice!];
        for (const output of [direct, carried]) {
          const replies = output ?? [];
          expect(replies.flatMap((reply) => reply.mediaUrls ?? []).toSorted()).toEqual(
            expected.toSorted(),
          );
          expect(
            replies.find((reply) => reply.mediaUrls?.includes(imageUrl))?.audioAsVoice,
          ).toBeFalsy();
          const spoken = replies.find((reply) => reply.mediaUrls?.includes(voice!));
          expect(spoken).toMatchObject(voicePayload);
          expectSuppressionDelivery(spoken);
        }
      }
    }
  },
);
