import { describe, expect, it } from "vitest";
import {
  getReplyPayloadMetadata,
  isReplyPayloadTerminalContent,
  setReplyPayloadMetadata,
} from "../../../auto-reply/reply-payload.js";
import {
  getCoreTtsAttemptResultMediaUrls,
  markCoreTtsAttemptResult,
} from "../../tools/tts-tool-result-provenance.js";
import { buildEmbeddedRunPayloads } from "./payloads.js";
import { buildSourceReplyPayloadState } from "./source-reply-payloads.js";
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

  it("keeps a later Markdown selection from separate clean-yield messages", () => {
    const payloads = buildEmbeddedRunPayloads({
      assistantTexts: ["Waiting.", `Chosen.\n![image](${imageUrl})`],
      cleanYield: true,
      lastAssistant: undefined,
      sessionKey: "agent:main:selection",
    });
    expect(payloads).toEqual([
      { text: "Waiting.", isCommentary: true, replyToTag: false },
      { text: `Chosen.\n![image](${imageUrl})`, isCommentary: true, replyToTag: false },
    ]);
    const output = mergeExplicit({
      toolMediaUrls: [imageUrl, "https://example.test/unused.png"],
      payloads,
    });
    expect(output).toEqual([
      payloads[0],
      { ...payloads[1], text: "Chosen." },
      media(imageUrl, { replyToTag: false }),
    ]);
  });

  it("collects distinct later selections and delivers a repeated URL once", () => {
    const other = "https://example.test/other.png";
    const output = mergeExplicit({
      toolMediaUrls: [imageUrl, other, "https://example.test/unused.png"],
      payloads: [
        { text: "Waiting.", isCommentary: true },
        { text: `First. ![one](${imageUrl})`, isCommentary: true },
        { text: `Second. ![two](${other}) ![again](${imageUrl})`, isCommentary: true },
      ],
    });
    expect(output).toEqual([
      { text: "Waiting.", isCommentary: true },
      { text: "First.", isCommentary: true },
      media(imageUrl),
      { text: "Second.", isCommentary: true },
      media(other),
    ]);
  });

  it.each(["single", "listed", "both"] as const)(
    "keeps later %s attachment metadata without duplicating its Markdown selection",
    (fields) => {
      const metadata = { assistantMessageIndex: 9, assistantTranscriptOwned: true };
      const attached = setReplyPayloadMetadata(
        {
          text: "Attached.",
          ...(fields !== "listed" ? { mediaUrl: imageUrl } : {}),
          ...(fields !== "single" ? { mediaUrls: [imageUrl] } : {}),
        },
        metadata,
      );
      const output = mergeExplicit({
        toolMediaUrls: [imageUrl, "https://example.test/unused.png"],
        payloads: [
          { text: "Waiting.", isCommentary: true },
          { text: `Chosen. ![image](${imageUrl})`, isCommentary: true },
          attached,
        ],
      });
      expect(output).toEqual([
        { text: "Waiting.", isCommentary: true },
        { text: "Chosen.", isCommentary: true },
        media(imageUrl, { text: "Attached." }),
      ]);
      expect(attached.text).toBe("Attached.");
      expect(getReplyPayloadMetadata(output[2]!)).toEqual(metadata);
      expect(
        output.flatMap(
          (payload) => payload.mediaUrls ?? (payload.mediaUrl ? [payload.mediaUrl] : []),
        ),
      ).toEqual([imageUrl]);
    },
  );

  it("does not place a current selection onto an earlier input payload", () => {
    const metadata = { precedingInputAnswer: true as const, assistantMessageIndex: 3 };
    const previous = setReplyPayloadMetadata({ text: "Earlier answer." }, metadata);
    const output = mergeExplicit({
      toolMediaUrls: [imageUrl],
      payloads: [previous, { text: `Chosen. ![image](${imageUrl})`, isCommentary: true }],
    });
    expect(output).toEqual([previous, { text: "Chosen.", isCommentary: true }, media(imageUrl)]);
    expect(output[0]).toBe(previous);
    expect(getReplyPayloadMetadata(output[0]!)).toEqual(metadata);
  });

  it("does not use an earlier input or source mirror to select new tool media", () => {
    const previous = setReplyPayloadMetadata(
      { text: `Earlier. ![image](${imageUrl})` },
      { precedingInputAnswer: true },
    );
    const mirror = setReplyPayloadMetadata(
      { text: `Already sent. ![image](${imageUrl})` },
      { sourceReplyTranscriptMirror: { sessionKey: "agent:main", text: "already sent" } },
    );
    const payloads = [{ text: "Waiting.", isCommentary: true }, previous, mirror];
    const output = mergeExplicit({
      toolMediaUrls: [imageUrl],
      payloads,
      sourceReplyDeliveryMode: "message_tool_only",
    });
    expect(output).toEqual(payloads);
    expect(getReplyPayloadMetadata(output[1]!)).toEqual(getReplyPayloadMetadata(previous));
    expect(getReplyPayloadMetadata(output[2]!)).toEqual(getReplyPayloadMetadata(mirror));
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

it.each(["current", "carried"] as const)(
  "keeps finalAnswerOnly stricter than later waiting selections (%s)",
  (source) => {
    const payloads = buildEmbeddedRunPayloads({
      assistantTexts: ["Waiting.", `Chosen.\n![image](${imageUrl})`],
      cleanYield: true,
      lastAssistant: undefined,
      sessionKey: "agent:main:selection",
    });
    const batch = { toolMediaUrls: [imageUrl] };
    const params = { payloads, allowImplicitToolMedia: false, finalAnswerOnly: true };
    const output =
      source === "current"
        ? mergeAttemptToolMediaPayloads({ ...batch, ...params })
        : pending(batch).merge(params);
    expect(output).toEqual(payloads);
  },
);

it.each(["current", "carried"] as const)(
  "keeps independently owned later attachments deliverable under source suppression (%s)",
  (source) => {
    for (const kind of ["host", "tts"] as const) {
      const operationalRunInstance = {};
      const url = kind === "tts" ? voiceBatch.toolMediaUrls[0]! : imageUrl;
      const batch =
        kind === "tts"
          ? markCoreTtsAttemptResult({ ...voiceBatch }, [url], operationalRunInstance)
          : { toolMediaUrls: [url], hostOwnedToolMediaUrls: [url], toolTrustedLocalMedia: true };
      const attached = media(url, { text: "Authored attachment." });
      const params = {
        payloads: [{ text: "Waiting.", isCommentary: true }, attached],
        allowImplicitToolMedia: false,
        sourceReplyDeliveryMode: "message_tool_only" as const,
      };
      const output =
        (source === "current"
          ? mergeAttemptToolMediaPayloads({
              ...batch,
              ...params,
              toolAutoDeliveryMediaUrls: getCoreTtsAttemptResultMediaUrls(
                batch,
                [url],
                operationalRunInstance,
              ),
            })
          : pending(batch).merge(params, operationalRunInstance)) ?? [];
      const narration = output.find((payload) => payload.text === attached.text);
      expect(narration?.mediaUrl).toBeUndefined();
      expect(narration?.mediaUrls).toBeUndefined();
      expect(getReplyPayloadMetadata(narration!)?.deliverDespiteSourceReplySuppression).not.toBe(
        true,
      );
      const independentlyDelivered = output.filter(
        (payload) => getReplyPayloadMetadata(payload)?.deliverDespiteSourceReplySuppression,
      );
      expect(independentlyDelivered).toEqual([
        media(url, { trustedLocalMedia: true, audioAsVoice: kind === "tts" || undefined }),
      ]);
    }
  },
);

it.each(["current", "carried"] as const)(
  "projects later local-file provenance without widening unrelated media (%s)",
  (source) => {
    const local = "/tmp/selected.png";
    const unrelated = "/tmp/unrelated.png";
    for (const field of ["single", "listed", "both"] as const) {
      for (const authority of ["trusted", "created"] as const) {
        for (const mixed of [false, true]) {
          const urls = mixed ? [local, unrelated] : [local];
          const metadata = { assistantMessageIndex: 9, replyToIdExplicit: true };
          const attached = setReplyPayloadMetadata(
            {
              text: "Attached.",
              ...(field !== "listed" ? { mediaUrl: local } : {}),
              ...(field !== "single" || mixed ? { mediaUrls: urls } : {}),
              replyToId: "selected-message",
              replyToTag: true,
              replyToCurrent: false,
            },
            metadata,
          );
          const receipt = {
            sources: [local],
            messagingToolSentTargets: [],
            messagingToolSentMediaUrls: [local],
          };
          const batch = {
            toolMediaUrls: [local],
            toolTrustedLocalMedia: authority === "trusted",
            toolCreatedMediaUrls: authority === "created" ? [local] : undefined,
            carriedMediaSends: [receipt],
          };
          const params = {
            payloads: [{ text: "Waiting.", isCommentary: true }, attached],
            allowImplicitToolMedia: false,
          };
          const carry = pending(batch);
          carry.retainSends({ messagingToolSentTargets: [], messagingToolSentMediaUrls: [local] });
          const output =
            (source === "current"
              ? mergeAttemptToolMediaPayloads({ ...batch, ...params })
              : carry.merge(params)) ?? [];
          const references = (payload: Payload) =>
            payload.mediaUrls ?? (payload.mediaUrl ? [payload.mediaUrl] : []);
          expect(output.flatMap(references).filter((url) => url === local)).toEqual([local]);
          const selected = output.find((payload) => references(payload).includes(local))!;
          expect(selected).toMatchObject({
            replyToId: "selected-message",
            replyToTag: true,
            replyToCurrent: false,
          });
          expect(getReplyPayloadMetadata(selected)).toMatchObject(metadata);
          expect(
            selected.trustedLocalMedia ||
              getReplyPayloadMetadata(selected)?.toolCreatedMediaUrls?.includes(local),
          ).toBe(true);
          expect(getReplyPayloadMetadata(selected)?.carriedMediaSends).toEqual([receipt]);
          if (mixed) {
            const other = output.find((payload) => references(payload).includes(unrelated))!;
            expect(other.trustedLocalMedia).not.toBe(true);
            expect(other.audioAsVoice).not.toBe(true);
            expect(getReplyPayloadMetadata(other)?.toolCreatedMediaUrls).not.toContain(unrelated);
            expect(
              getReplyPayloadMetadata(other)?.carriedMediaSends?.flatMap((sent) => sent.sources) ??
                [],
            ).not.toContain(unrelated);
          }
        }
      }
    }
  },
);

it("keeps two carried producers separate on a later structured attachment", () => {
  const local = "/tmp/selected.png";
  const voice = voiceBatch.toolMediaUrls[0]!;
  const attached = setReplyPayloadMetadata(
    {
      text: "Attached.",
      mediaUrl: local,
      mediaUrls: [local, voice],
      replyToId: "selected-message",
    },
    { assistantMessageIndex: 9 },
  );
  const output =
    pending({ toolMediaUrls: [local], toolCreatedMediaUrls: [local] }, voiceBatch).merge({
      payloads: [{ text: "Waiting.", isCommentary: true }, attached],
      allowImplicitToolMedia: false,
    }) ?? [];
  const selected = output.find((payload) => payload.mediaUrls?.includes(local))!;
  const spoken = output.find((payload) => payload.mediaUrls?.includes(voice))!;
  expect(selected.audioAsVoice).not.toBe(true);
  expect(selected.trustedLocalMedia).not.toBe(true);
  expect(getReplyPayloadMetadata(selected)?.toolCreatedMediaUrls).toEqual([local]);
  expect(spoken.audioAsVoice).toBe(true);
  expect(spoken.trustedLocalMedia).toBe(true);
  expect(selected.replyToId).toBe("selected-message");
  expect(spoken.replyToId).toBe("selected-message");
  expect(getReplyPayloadMetadata(selected)?.assistantMessageIndex).toBe(9);
  expect(getReplyPayloadMetadata(spoken)?.assistantMessageIndex).toBe(9);
  expect(output.flatMap((payload) => payload.mediaUrls ?? [])).toEqual([local, voice]);
});

it.each(["current", "carried"] as const)(
  "keeps a later Markdown attachment's reply target (%s)",
  (source) => {
    const reply = setReplyPayloadMetadata(
      {
        text: `Chosen. ![image](${imageUrl})`,
        isCommentary: true,
        replyToId: "selected-message",
        replyToTag: true,
      },
      { assistantMessageIndex: 9, replyToIdExplicit: true },
    );
    const params = {
      payloads: [{ text: "Waiting.", isCommentary: true }, reply],
      allowImplicitToolMedia: false,
    };
    const batch = { toolMediaUrls: [imageUrl] };
    const output =
      (source === "current"
        ? mergeAttemptToolMediaPayloads({ ...batch, ...params })
        : pending(batch).merge(params)) ?? [];
    const selected = output.find((payload) => payload.mediaUrls?.includes(imageUrl))!;
    expect(selected).toMatchObject({ replyToId: "selected-message", replyToTag: true });
    expect(getReplyPayloadMetadata(selected)).toMatchObject({
      assistantMessageIndex: 9,
      replyToIdExplicit: true,
    });
  },
);

it.each(["current", "carried"] as const)(
  "keeps source trust with an untrusted producer (%s)",
  (source) => {
    const url = "/tmp/source-trusted.png";
    const attached = { text: "Selected.", mediaUrl: url, trustedLocalMedia: true };
    const batch = { toolMediaUrls: [url] };
    for (const allowImplicitToolMedia of [undefined, false]) {
      const params = {
        payloads:
          allowImplicitToolMedia === false
            ? [{ text: "Waiting.", isCommentary: true }, attached]
            : [attached],
        allowImplicitToolMedia,
      };
      const output =
        (source === "current"
          ? mergeAttemptToolMediaPayloads({ ...batch, ...params })
          : pending(batch).merge(params)) ?? [];
      expect(output.find((payload) => payload.mediaUrls?.includes(url))?.trustedLocalMedia).toBe(
        true,
      );
    }
    expect(attached).toEqual({ text: "Selected.", mediaUrl: url, trustedLocalMedia: true });
  },
);

it.each(["current", "carried"] as const)(
  "scopes generic and host metadata from one producer (%s)",
  (source) => {
    const generic = "/tmp/generic.png";
    const host = "/tmp/host.png";
    const receipt = {
      sources: [generic, host],
      messagingToolSentTargets: [],
      messagingToolSentMediaUrls: [generic, host],
    };
    const batch = {
      toolMediaUrls: [generic, host],
      hostOwnedToolMediaUrls: [host],
      toolCreatedMediaUrls: [generic, host],
      carriedMediaSends: [receipt],
    };
    const attached = { text: "Selected.", mediaUrls: [generic, host], replyToId: "route-message" };
    const params = {
      payloads: [{ text: "Waiting.", isCommentary: true }, attached],
      allowImplicitToolMedia: false,
      sourceReplyDeliveryMode: "message_tool_only" as const,
    };
    const carry = pending(batch);
    carry.retainSends({
      messagingToolSentTargets: [],
      messagingToolSentMediaUrls: [generic, host],
    });
    const output =
      (source === "current"
        ? mergeAttemptToolMediaPayloads({ ...batch, ...params })
        : carry.merge(params)) ?? [];
    const normal = output.find((payload) => payload.mediaUrls?.includes(generic))!;
    const owned = output.find((payload) => payload.mediaUrls?.includes(host))!;
    expect(getReplyPayloadMetadata(normal)?.toolCreatedMediaUrls).toEqual([generic]);
    expect(getReplyPayloadMetadata(owned)?.toolCreatedMediaUrls).toEqual([host]);
    expect(getReplyPayloadMetadata(normal)?.carriedMediaSends).toEqual([
      { ...receipt, sources: [generic] },
    ]);
    expect(getReplyPayloadMetadata(owned)?.carriedMediaSends).toEqual([
      { ...receipt, sources: [host] },
    ]);
    expect(getReplyPayloadMetadata(normal)?.deliverDespiteSourceReplySuppression).not.toBe(true);
    expectSuppressionDelivery(owned);
    expect(normal.replyToId).toBe("route-message");
    expect(owned.replyToId).toBe("route-message");
  },
);

it.each(["current", "carried"] as const)(
  "projects receipts once and leaves its input unchanged (%s)",
  (source) => {
    const local = "/tmp/generated.png";
    const other = "/tmp/source-only.png";
    const sourceReceipt = {
      sources: [other],
      messagingToolSentTargets: [],
      messagingToolSentMediaUrls: [other],
    };
    const generatedReceipt = {
      sources: [local],
      messagingToolSentTargets: [],
      messagingToolSentMediaUrls: [local],
    };
    const attached = setReplyPayloadMetadata(
      { text: "Selected.", mediaUrls: [local, other], replyToId: "route-message" },
      { carriedMediaSends: [sourceReceipt] },
    );
    const batch = {
      toolMediaUrls: [local],
      toolCreatedMediaUrls: [local],
      carriedMediaSends: [generatedReceipt],
    };
    const carry = pending(batch);
    carry.retainSends({ messagingToolSentTargets: [], messagingToolSentMediaUrls: [local] });
    const params = {
      payloads: [{ text: "Waiting.", isCommentary: true }, attached],
      allowImplicitToolMedia: false,
    };
    const snapshot = structuredClone(
      params.payloads.map((payload) => ({ payload, metadata: getReplyPayloadMetadata(payload) })),
    );
    const apply = (payloads: Payload[]) =>
      (source === "current"
        ? mergeAttemptToolMediaPayloads({ ...batch, ...params, payloads })
        : carry.merge({ ...params, payloads })) ?? [];
    const first = apply(params.payloads);
    const second = apply(first);
    const snapshotOf = (payloads: Payload[]) =>
      payloads.map((payload) => ({ payload, metadata: getReplyPayloadMetadata(payload) }));
    expect(snapshotOf(second)).toEqual(snapshotOf(first));
    expect(snapshotOf(params.payloads)).toEqual(snapshot);
    const own = first.find((payload) => payload.mediaUrls?.includes(other))!;
    const generated = first.find((payload) => payload.mediaUrls?.includes(local))!;
    expect(getReplyPayloadMetadata(own)?.carriedMediaSends).toEqual([
      sourceReceipt,
      generatedReceipt,
    ]);
    expect(generated).toBe(own);
  },
);

it.each(["current", "carried"] as const)(
  "keeps default mixed voice files in one producer group (%s)",
  async (source) => {
    const voice = "/tmp/voice.opus";
    const recording = "/tmp/recording.mp3";
    const batch = {
      toolMediaUrls: [voice, recording],
      toolAudioAsVoice: true,
      toolVoiceMediaUrls: [voice],
    };
    const params = { payloads: [{ text: "Done." }] };
    const output =
      (source === "current"
        ? mergeAttemptToolMediaPayloads({ ...batch, ...params })
        : pending(batch).merge(params)) ?? [];
    expect(output).toHaveLength(1);
    expect(output[0]).toMatchObject({ mediaUrls: [voice, recording], audioAsVoice: true });
    const { filterMessagingToolMediaDuplicates } =
      await import("../../../auto-reply/reply/reply-payloads-dedupe.js");
    const remaining = filterMessagingToolMediaDuplicates({
      payloads: output,
      sentMediaUrls: [voice],
    });
    expect(remaining[0]?.mediaUrls).toEqual([recording]);
    expect(remaining[0]?.audioAsVoice).not.toBe(true);
  },
);

it.each(["current", "carried"] as const)(
  "keeps explicit and newly inspected comparison facts (%s)",
  (source) => {
    const explicit = "/tmp/explicit.png";
    const inspected = "/tmp/inspected.png";
    const batch = { toolMediaUrls: [explicit, inspected], inspectedImageUrls: [inspected] };
    const params = { payloads: [{ text: "Compare.", mediaUrls: [explicit] }] };
    const output =
      (source === "current"
        ? mergeAttemptToolMediaPayloads({ ...batch, ...params })
        : pending(batch).merge(params)) ?? [];
    const images = output.find((payload) => payload.mediaUrls?.includes(inspected))!;
    expect(getReplyPayloadMetadata(images)?.imageComparison).toEqual({
      explicit: new Set([explicit]),
      inspected: new Set([inspected]),
    });
  },
);

it("deduplicates complete receipt evidence rather than only its sources", () => {
  const url = "/tmp/source-only.png";
  const route = (to: string) => ({
    sources: [url],
    messagingToolSentMediaUrls: [url],
    messagingToolSentTargets: [{ tool: "message", provider: "signal", to, mediaUrls: [url] }],
  });
  const first = route("recipient-a");
  const second = route("recipient-b");
  const attached = setReplyPayloadMetadata(
    { mediaUrl: url, replyToId: "selected-message" },
    { carriedMediaSends: [first, second] },
  );
  const batch = { toolMediaUrls: [url], carriedMediaSends: [structuredClone(first)] };
  const output =
    mergeAttemptToolMediaPayloads({
      ...batch,
      payloads: [attached],
      allowImplicitToolMedia: false,
    }) ?? [];
  expect(getReplyPayloadMetadata(output[0]!)?.carriedMediaSends).toEqual([first, second]);
  const again =
    mergeAttemptToolMediaPayloads({ ...batch, payloads: output, allowImplicitToolMedia: false }) ??
    [];
  expect(getReplyPayloadMetadata(again[0]!)?.carriedMediaSends).toEqual([first, second]);
});

it("preserves absent and empty results without a selected file", () => {
  const payloads: Payload[] = [];
  expect(mergeAttemptToolMediaPayloads({ allowImplicitToolMedia: false })).toBeUndefined();
  expect(mergeAttemptToolMediaPayloads({ payloads, finalAnswerOnly: true })).toBe(payloads);
  expect(pending({ toolMediaUrls: [imageUrl] }).merge({ allowImplicitToolMedia: false })).toEqual(
    [],
  );
});

it.each(["current", "carried"] as const)(
  "keeps default and final output order separate from ownership priority (%s)",
  (source) => {
    const generic = "/tmp/generic.png";
    const host = "/tmp/host.png";
    const auto = "/tmp/voice.opus";
    for (const finalAnswerOnly of [undefined, true]) {
      const run = {};
      const batch = markCoreTtsAttemptResult(
        {
          toolMediaUrls: [generic, host, auto],
          hostOwnedToolMediaUrls: [host],
          toolAudioAsVoice: true,
          toolVoiceMediaUrls: [auto],
        },
        [auto],
        run,
      );
      const params = {
        payloads: [{ text: "Done.", mediaUrls: [generic, host] }],
        finalAnswerOnly,
        sourceReplyDeliveryMode: "message_tool_only" as const,
      };
      const output =
        (source === "current"
          ? mergeAttemptToolMediaPayloads({
              ...batch,
              ...params,
              toolAutoDeliveryMediaUrls: getCoreTtsAttemptResultMediaUrls(
                batch,
                batch.toolMediaUrls,
                run,
              ),
            })
          : pending(batch).merge(params, run)) ?? [];
      expect(output.flatMap((payload) => payload.mediaUrls ?? [])).toEqual([generic, host, auto]);
    }
  },
);

it.each(["current", "carried"] as const)(
  "orders strict selections by source payload despite reversed producer order (%s)",
  (source) => {
    const first = "/tmp/first.png";
    const second = "/tmp/second.png";
    const carry = pending({ toolMediaUrls: [second] }, { toolMediaUrls: [first] });
    const params = {
      payloads: [
        { text: `First. ![first](${first})`, isCommentary: true },
        { text: `Second. ![second](${second})`, isCommentary: true },
      ],
      allowImplicitToolMedia: false,
    };
    const output =
      (source === "current"
        ? mergeAttemptToolMediaPayloads({ ...params, toolMediaUrls: [second, first] })
        : carry.merge(params)) ?? [];
    expect(output.flatMap((payload) => payload.mediaUrls ?? [])).toEqual([first, second]);
    expect(output.map((payload) => payload.text ?? payload.mediaUrl)).toEqual([
      "First.",
      first,
      "Second.",
      second,
    ]);
  },
);

it("keeps default carried output separate when the anchor has unrelated authored media", () => {
  const other = "/tmp/authored.png";
  const generated = "/tmp/generated.png";
  const source = { text: "Done.", mediaUrl: other };
  const output = pending({ toolMediaUrls: [generated] }).merge({ payloads: [source] });
  expect(output).toEqual([source, media(generated)]);
  expect(output?.[0]).toBe(source);
});

it("keeps a separate carried file off the authored reply's transcript identity", () => {
  const authored = "/tmp/front.png";
  const generated = "/tmp/report.png";
  const identity = {
    assistantMessageIndex: 7,
    assistantTranscriptOwned: true,
    assistantTranscriptIdempotencyKey: "answer-7",
  };
  const source = setReplyPayloadMetadata({ text: "Done.", mediaUrl: authored }, identity);
  const output = pending({ toolMediaUrls: [generated] }).merge({ payloads: [source] }) ?? [];
  expect(output).toEqual([source, media(generated)]);
  expect(getReplyPayloadMetadata(source)).toMatchObject(identity);
  const carried = getReplyPayloadMetadata(output[1]!);
  expect(carried?.assistantMessageIndex).toBeUndefined();
  expect(carried?.assistantTranscriptOwned).toBeUndefined();
  expect(carried?.assistantTranscriptIdempotencyKey).toBeUndefined();
});

it.each(["current", "carried"] as const)(
  "never annotates a source mirror with zero-URL voice flags (%s)",
  (source) => {
    const mirror = setReplyPayloadMetadata(
      { text: "Already sent." },
      { sourceReplyTranscriptMirror: { sessionKey: "agent:main", text: "Already sent." } },
    );
    const params = { payloads: [mirror], sourceReplyDeliveryMode: "message_tool_only" as const };
    const batch = { toolAudioAsVoice: true, toolTrustedLocalMedia: true };
    const output =
      source === "current"
        ? mergeAttemptToolMediaPayloads({ ...batch, ...params })
        : pending(batch).merge(params);
    expect(output).toEqual([mirror]);
    expect(output?.[0]).toBe(mirror);
    expect(output?.[0]?.audioAsVoice).toBeUndefined();
  },
);

it.each(["current", "carried"] as const)(
  "clears media metadata from narration after owned projection (%s)",
  (source) => {
    const url = "/tmp/owned.png";
    const receipt = {
      sources: [url],
      messagingToolSentTargets: [],
      messagingToolSentMediaUrls: [url],
    };
    const narrated = setReplyPayloadMetadata(
      { text: "Keep this narration.", mediaUrl: url },
      {
        toolCreatedMediaUrls: [url],
        toolVoiceMediaUrls: [url],
        carriedMediaSends: [receipt],
        replyMediaSourceUrls: new Map([["/tmp/unrelated.png", ["./unrelated.png"]]]),
      },
    );
    const batch = { toolMediaUrls: [url], hostOwnedToolMediaUrls: [url] };
    const params = {
      payloads: [narrated],
      allowImplicitToolMedia: false,
      sourceReplyDeliveryMode: "message_tool_only" as const,
    };
    const output =
      (source === "current"
        ? mergeAttemptToolMediaPayloads({ ...batch, ...params })
        : pending(batch).merge(params)) ?? [];
    const narration = output.find((payload) => payload.text === narrated.text)!;
    expect(narration.mediaUrl).toBeUndefined();
    expect(getReplyPayloadMetadata(narration)?.toolCreatedMediaUrls).toBeUndefined();
    expect(getReplyPayloadMetadata(narration)?.toolVoiceMediaUrls).toBeUndefined();
    expect(getReplyPayloadMetadata(narration)?.carriedMediaSends).toBeUndefined();
    expect(getReplyPayloadMetadata(narration)).not.toHaveProperty("replyMediaSourceUrls");
    expect(getReplyPayloadMetadata(narrated)?.replyMediaSourceUrls).toEqual(
      new Map([["/tmp/unrelated.png", ["./unrelated.png"]]]),
    );
    expect(getReplyPayloadMetadata(narrated)?.toolCreatedMediaUrls).toEqual([url]);
  },
);

it.each(["current", "carried"] as const)(
  "retains source-only voice through an alias while projecting another file (%s)",
  async (source) => {
    const originalVoice = "/tmp/original-voice.opus";
    const managedVoice = "/tmp/managed-voice.opus";
    const image = "/tmp/image.png";
    const narrated = setReplyPayloadMetadata(
      { text: "Done.", mediaUrls: [managedVoice, image], audioAsVoice: true },
      {
        toolVoiceMediaUrls: [originalVoice],
        replyMediaSourceUrls: new Map([[managedVoice, [originalVoice]]]),
      },
    );
    const batch = { toolMediaUrls: [image] };
    for (const allowImplicitToolMedia of [undefined, false]) {
      const params = { payloads: [narrated], allowImplicitToolMedia };
      const output =
        (source === "current"
          ? mergeAttemptToolMediaPayloads({ ...batch, ...params })
          : pending(batch).merge(params)) ?? [];
      const voice = output.find((payload) => payload.mediaUrls?.includes(managedVoice))!;
      expect(voice.audioAsVoice).toBe(true);
      expect(getReplyPayloadMetadata(voice)?.toolVoiceMediaUrls).toEqual([managedVoice]);
      const { filterMessagingToolMediaDuplicates } =
        await import("../../../auto-reply/reply/reply-payloads-dedupe.js");
      const remaining = filterMessagingToolMediaDuplicates({
        payloads: output,
        sentMediaUrls: [managedVoice],
      });
      expect(
        remaining.find((payload) => payload.mediaUrls?.includes(image))?.audioAsVoice,
      ).not.toBe(true);
    }
  },
);

it.each(["current", "carried"] as const)(
  "keeps independent artifacts out of the source's transcript and completion identity (%s)",
  async (source) => {
    const { filterMessagingToolReplyPayload } =
      await import("../../../auto-reply/reply/reply-payloads-dedupe.js");
    for (const kind of ["host", "tts"] as const) {
      for (const origin of ["mirror", "assistant"] as const) {
        for (const allowImplicitToolMedia of [undefined, false]) {
          const url = kind === "tts" ? voiceBatch.toolMediaUrls[0]! : imageUrl;
          const operationalRunInstance = {};
          const batch =
            kind === "tts"
              ? markCoreTtsAttemptResult({ ...voiceBatch }, [url], operationalRunInstance)
              : {
                  toolMediaUrls: [url],
                  hostOwnedToolMediaUrls: [url],
                  toolTrustedLocalMedia: true,
                };
          const original =
            origin === "mirror"
              ? buildSourceReplyPayloadState({
                  payloads: [{ text: "Progress already sent.", sourceReplyFinal: false }],
                  sessionKey: "agent:main:mirror",
                  runId: "mirror-run",
                }).replyItems[0]!
              : media(url, { text: "Assistant-owned narration." });
          const identity = {
            assistantMessageIndex: 7,
            assistantTranscriptOwned: true,
            assistantTranscriptIdempotencyKey: "source-message",
            assistantTranscriptSource: { itemId: "source-item", committedMessageSeq: 11 },
            localTranscriptDeliveryConfirmed: true as const,
            providerNoticeSentence: "Source notice.",
            tts: { tagged: true as const, text: "Only the source is spoken." },
          };
          setReplyPayloadMetadata(original, identity);
          const before = { ...getReplyPayloadMetadata(original) };
          const send = {
            tool: "message",
            provider: "signal",
            to: "+15555550123",
            mediaUrls: [url],
            allMediaDelivered: true,
          };
          const receipt = {
            sources: [url],
            messagingToolSentTargets: [send],
            messagingToolSentMediaUrls: [url],
          };
          const carry = pending(batch);
          carry.retainSends(receipt);
          const params = {
            payloads: [original],
            allowImplicitToolMedia,
            sourceReplyDeliveryMode: "message_tool_only" as const,
          };
          const output =
            (source === "current"
              ? mergeAttemptToolMediaPayloads({
                  ...batch,
                  ...params,
                  carriedMediaSends: [receipt],
                  toolAutoDeliveryMediaUrls: getCoreTtsAttemptResultMediaUrls(
                    batch,
                    [url],
                    operationalRunInstance,
                  ),
                })
              : carry.merge(params, operationalRunInstance)) ?? [];
          const artifact = output.find(
            (payload) => payload !== original && payload.mediaUrls?.includes(url),
          )!;
          expect(artifact).toBeDefined();
          expect(isReplyPayloadTerminalContent(artifact)).toBe(true);
          const metadata = getReplyPayloadMetadata(artifact)!;
          for (const key of [
            "sourceReplyTranscriptMirror",
            "sourceReplyFinal",
            "assistantMessageIndex",
            "assistantTranscriptOwned",
            "assistantTranscriptIdempotencyKey",
            "assistantTranscriptSource",
            "localTranscriptDeliveryConfirmed",
            "providerNoticeSentence",
            "tts",
          ] as const) {
            expect(metadata[key], `${origin}/${kind}/${key}`).toBeUndefined();
          }
          expect(metadata.carriedMediaSends).toEqual([receipt]);
          expectSuppressionDelivery(artifact);
          expect(
            filterMessagingToolReplyPayload({
              payload: artifact,
              messageProvider: "signal",
              originatingTo: send.to,
            }),
          ).toEqual([]);
          expect(getReplyPayloadMetadata(original)).toEqual(before);
          expect(output.find((payload) => payload.text === original.text)).toBeDefined();
        }
      }
    }
  },
);

for (const source of ["current", "carried"] as const) {
  it.each(["absent", "unrelated", "relevant"] as const)(
    `preserves normalization aliases for already-sent media (${source}, %s)`,
    async (aliases) => {
      const { buildReplyPayloads } =
        await import("../../../auto-reply/reply/agent-runner-payloads.js");
      const { applyPreparedReplyMedia } =
        await import("../../../auto-reply/reply/reply-media-paths.js");
      const raw = "./already-sent.txt";
      const original = "/workspace/already-sent.txt";
      const managed = "/managed/already-sent.txt";
      const metadata = {
        assistantMessageIndex: 1,
        ...(aliases === "absent"
          ? {}
          : {
              replyMediaSourceUrls: new Map<string, readonly string[]>([
                aliases === "relevant"
                  ? [raw, [original]]
                  : ["/unrelated.png", ["./unrelated.png"]],
              ]),
            }),
      };
      const authored = setReplyPayloadMetadata(
        { text: "Keep this narration.", mediaUrl: raw },
        metadata,
      );
      const batch: MergeParams = {
        toolMediaUrls: [raw],
        carriedMediaSends: [
          {
            sources: [raw],
            messagingToolSentTargets: [
              {
                tool: "message",
                provider: "telegram",
                to: "telegram:123",
                mediaUrls: [original],
              },
            ],
            messagingToolSentMediaUrls: [original],
          },
        ],
      };
      const carry = pending(batch);
      carry.retainSends(batch.carriedMediaSends![0]!);
      const payloads =
        (source === "current"
          ? mergeAttemptToolMediaPayloads({ ...batch, payloads: [authored] })
          : carry.merge({ payloads: [authored] })) ?? [];
      const selected = payloads.find((payload) => payload.mediaUrls?.includes(raw))!;
      expect(selected).toBeDefined();
      if (aliases === "relevant") {
        expect(getReplyPayloadMetadata(selected)?.replyMediaSourceUrls).toEqual(
          new Map([[raw, [original]]]),
        );
      } else {
        expect(getReplyPayloadMetadata(selected)).not.toHaveProperty("replyMediaSourceUrls");
      }
      const final = await buildReplyPayloads({
        payloads,
        messageProvider: "telegram",
        originatingTo: "telegram:123",
        blockStreamingEnabled: false,
        blockReplyPipeline: null,
        replyToMode: "off",
        normalizeMediaPaths: async (payload) =>
          applyPreparedReplyMedia(payload, [
            { source: raw, outcome: { mediaUrl: managed, trustedLocalMedia: true } },
            { source: original, outcome: { mediaUrl: managed, trustedLocalMedia: true } },
          ]),
      });
      expect(final.replyPayloads.map((payload) => payload.text)).toEqual([authored.text]);
      expect(final.replyPayloads.flatMap((payload) => payload.mediaUrls ?? [])).toEqual([]);
      expect(authored).toEqual({ text: "Keep this narration.", mediaUrl: raw });
      expect(getReplyPayloadMetadata(authored)).toEqual(metadata);
      expect(getReplyPayloadMetadata(authored)?.replyMediaSourceUrls).toEqual(
        aliases === "absent"
          ? undefined
          : new Map([
              aliases === "relevant" ? [raw, [original]] : ["/unrelated.png", ["./unrelated.png"]],
            ]),
      );
    },
  );
}

it("keeps a committed reply's transcript mirror off a separate carried attachment", () => {
  const preview = "/tmp/preview.png";
  const report = "/tmp/report.png";
  const mirror = {
    sessionKey: "agent:main",
    transcriptOwner: true,
    text: "Preview sent.",
    mediaUrls: [preview],
    idempotencyKey: "preview-send",
  };
  const source = setReplyPayloadMetadata(
    { text: "Preview sent.", mediaUrl: preview },
    { sourceReplyTranscriptMirror: mirror },
  );
  const output = pending({ toolMediaUrls: [report] }).merge({ payloads: [source] });
  expect(output).toEqual([source, media(report)]);
  expect(getReplyPayloadMetadata(output![0]!)?.sourceReplyTranscriptMirror).toEqual(mirror);
  expect(getReplyPayloadMetadata(output![1]!)?.sourceReplyTranscriptMirror).toBeUndefined();
});

it("keeps authored attachment order when the tool batch repeats one of them", () => {
  const front = "/tmp/front.png";
  const back = "/tmp/back.png";
  const output = merge([front], [{ text: "Both sides.", mediaUrls: [front, back] }]);
  expect(output).toHaveLength(1);
  expect(output[0]).toMatchObject({ mediaUrl: front, mediaUrls: [front, back] });
});

it.each(["core TTS", "auto delivery"] as const)(
  "keeps the tool batch order on an ordinary completed reply with a %s file",
  (producer) => {
    const operationalRunInstance = {};
    const recording = "/tmp/recording.mp3";
    const narration = "/tmp/narration.opus";
    const batch =
      producer === "core TTS"
        ? markCoreTtsAttemptResult(
            { toolMediaUrls: [recording, narration] },
            [narration],
            operationalRunInstance,
          )
        : { toolMediaUrls: [recording, narration] };
    const output =
      mergeAttemptToolMediaPayloads({
        ...batch,
        payloads: [{ text: "Done." }],
        toolAutoDeliveryMediaUrls:
          producer === "core TTS"
            ? getCoreTtsAttemptResultMediaUrls(batch, [narration], operationalRunInstance)
            : [narration],
      }) ?? [];
    expect(output.flatMap((reply) => reply.mediaUrls ?? [])).toEqual([recording, narration]);
  },
);

it("keeps a committed media-only reply's transcript mirror on its carried replacement", () => {
  const report = "/tmp/report.png";
  const mirror = {
    sessionKey: "agent:main",
    transcriptOwner: true,
    mediaUrls: [report],
    idempotencyKey: "report-send",
  };
  const source = setReplyPayloadMetadata(
    { mediaUrl: report, mediaUrls: [report] },
    { sourceReplyTranscriptMirror: mirror },
  );
  const output = pending({ toolMediaUrls: [report] }).merge({ payloads: [source] }) ?? [];
  expect(output).toHaveLength(1);
  expect(output[0]?.mediaUrls).toEqual([report]);
  expect(getReplyPayloadMetadata(output[0]!)?.sourceReplyTranscriptMirror).toEqual(mirror);
});

describe("completed reply audio in the media merge", () => {
  it("keeps a carried plain recording out of a completed reply's voice note", () => {
    const note = "/tmp/note.opus";
    const recording = "/tmp/recording.mp3";
    const carry = pending({ toolMediaUrls: [recording], toolTrustedLocalMedia: true });
    const reply = media(note, { text: "Here is the note.", audioAsVoice: true });
    const output = carry.merge({ payloads: [reply] }) ?? [];
    const voiceNote = output.find((payload) => payload.mediaUrls?.includes(note));
    const carried = output.find((payload) => payload.mediaUrls?.includes(recording));
    expect(voiceNote?.audioAsVoice).toBe(true);
    expect(carried?.mediaUrls).toEqual([recording]);
    expect(carried?.audioAsVoice).toBeFalsy();
  });

  it.each(["current", "carried"] as const)(
    "keeps a speech-only answer when tool media joins an earlier reply (%s)",
    (source) => {
      const chart = "/tmp/chart.png";
      const earlier: Payload = { text: "The first check is queued." };
      const speech = setReplyPayloadMetadata({} as Payload, {
        tts: { tagged: true as const, text: "The check passed." },
      });
      const params = { payloads: [earlier, speech] };
      const output =
        (source === "current"
          ? mergeAttemptToolMediaPayloads({ ...params, toolMediaUrls: [chart] })
          : pending({ toolMediaUrls: [chart] }).merge(params)) ?? [];
      expect(output.find((payload) => payload.mediaUrls?.includes(chart))?.text).toBe(
        "The first check is queued.",
      );
      expect(output).toContain(speech);
      expect(getReplyPayloadMetadata(speech)?.tts?.text).toBe("The check passed.");
    },
  );
});

describe("authored voice notes in the media merge", () => {
  it.each(["current", "carried"] as const)(
    "keeps an authored voice note after duplicate tool audio is removed (%s)",
    async (source) => {
      const { filterMessagingToolMediaDuplicates } =
        await import("../../../auto-reply/reply/reply-payloads-dedupe.js");
      const note = "/tmp/note.opus";
      const generated = "/tmp/generated.opus";
      const batch = {
        toolMediaUrls: [generated],
        toolAudioAsVoice: true,
        toolVoiceMediaUrls: [generated],
        toolTrustedLocalMedia: true,
      };
      const params = { payloads: [media(note, { text: "Here is the note.", audioAsVoice: true })] };
      const output =
        (source === "current"
          ? mergeAttemptToolMediaPayloads({ ...params, ...batch })
          : pending(batch).merge(params)) ?? [];
      expect(output.some((payload) => payload.mediaUrls?.includes(generated))).toBe(true);
      const remaining = filterMessagingToolMediaDuplicates({
        payloads: output,
        sentMediaUrls: [generated],
      });
      const voiceNote = remaining.find((payload) => payload.mediaUrls?.includes(note));
      expect(voiceNote?.mediaUrls).toEqual([note]);
      expect(voiceNote?.audioAsVoice).toBe(true);
    },
  );
});

describe("completed reply voice directive on tool audio", () => {
  it("keeps a completed reply's voice directive on the current tool audio it takes", () => {
    const recording = "/tmp/recording.opus";
    const reply: Payload = { text: "Here is the recording.", audioAsVoice: true };
    const output =
      mergeAttemptToolMediaPayloads({
        payloads: [reply],
        toolMediaUrls: [recording],
        toolTrustedLocalMedia: true,
      }) ?? [];
    const delivered = output.filter((payload) => payload.mediaUrls?.includes(recording));
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({
      text: "Here is the recording.",
      mediaUrls: [recording],
      audioAsVoice: true,
    });
  });

  it("keeps a carried recording on its own batch's voice setting beside a voice directive", () => {
    const recording = "/tmp/recording.opus";
    const reply: Payload = { text: "Here is the recording.", audioAsVoice: true };
    const output =
      pending({ toolMediaUrls: [recording], toolTrustedLocalMedia: true }).merge({
        payloads: [reply],
      }) ?? [];
    const delivered = output.find((payload) => payload.mediaUrls?.includes(recording));
    expect(delivered?.mediaUrls).toEqual([recording]);
    expect(delivered?.audioAsVoice).toBeFalsy();
  });
});

describe("voice directive after tool audio dedupe", () => {
  it("keeps a completed reply's voice note on current tool audio after duplicate tool voice is removed", async () => {
    const { filterMessagingToolMediaDuplicates } =
      await import("../../../auto-reply/reply/reply-payloads-dedupe.js");
    const generated = "/tmp/generated.opus";
    const recording = "/tmp/recording.opus";
    const output =
      mergeAttemptToolMediaPayloads({
        payloads: [{ text: "Here is the recording.", audioAsVoice: true }],
        toolMediaUrls: [generated, recording],
        toolAudioAsVoice: true,
        toolVoiceMediaUrls: [generated],
        toolTrustedLocalMedia: true,
      }) ?? [];
    const remaining = filterMessagingToolMediaDuplicates({
      payloads: output,
      sentMediaUrls: [generated],
    });
    const delivered = remaining.filter((payload) => payload.mediaUrls?.includes(recording));
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({ mediaUrls: [recording], audioAsVoice: true });
  });

  it("keeps a carried plain recording off voice mode after duplicate tool voice is removed", async () => {
    const { filterMessagingToolMediaDuplicates } =
      await import("../../../auto-reply/reply/reply-payloads-dedupe.js");
    const generated = "/tmp/generated.opus";
    const recording = "/tmp/recording.opus";
    const output =
      pending({
        toolMediaUrls: [generated, recording],
        toolAudioAsVoice: true,
        toolVoiceMediaUrls: [generated],
        toolTrustedLocalMedia: true,
      }).merge({ payloads: [{ text: "Here is the recording.", audioAsVoice: true }] }) ?? [];
    const remaining = filterMessagingToolMediaDuplicates({
      payloads: output,
      sentMediaUrls: [generated],
    });
    const delivered = remaining.find((payload) => payload.mediaUrls?.includes(recording));
    expect(delivered?.mediaUrls).toEqual([recording]);
    expect(delivered?.audioAsVoice).toBeFalsy();
  });
});

describe("carried attachment transcript identity after a split", () => {
  it.each([
    ["media-only reply", {}],
    ["reply with text", { text: "Done." }],
  ] as const)(
    "keeps the transcript key on the authored attachment when its carried file moves: %s",
    (_name, fields) => {
      const authored = "/tmp/front.png";
      const other = "/tmp/report.png";
      const identity = {
        assistantMessageIndex: 7,
        assistantTranscriptOwned: true,
        assistantTranscriptIdempotencyKey: "answer-7",
      };
      const source = setReplyPayloadMetadata({ ...fields, mediaUrl: authored }, identity);
      const output =
        pending({ toolMediaUrls: [authored] }, { toolMediaUrls: [other] }).merge({
          payloads: [source],
        }) ?? [];
      const front = output.filter((payload) => payload.mediaUrls?.includes(authored));
      const report = output.filter((payload) => payload.mediaUrls?.includes(other));
      expect(front).toHaveLength(1);
      expect(report).toHaveLength(1);
      expect(getReplyPayloadMetadata(front[0]!)).toMatchObject(identity);
      const carried = getReplyPayloadMetadata(report[0]!);
      expect(carried?.assistantMessageIndex).toBeUndefined();
      expect(carried?.assistantTranscriptOwned).toBeUndefined();
      expect(carried?.assistantTranscriptIdempotencyKey).toBeUndefined();
    },
  );
});
