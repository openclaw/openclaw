import { expect, it } from "vitest";
import type { ReplyMediaFailureCode } from "../../auto-reply/reply-payload.js";
import { applyPreparedReplyMedia } from "../../auto-reply/reply/reply-media-paths.js";
import { normalizeMediaReferenceForComparison } from "../../media/media-reference-comparison.js";
import { splitMediaFromOutput } from "../../media/parse.js";
import { readAssistantDisplayContent } from "../../shared/assistant-display-content.js";
import { buildAssistantReplyContent } from "./chat-assistant-content.js";
import type { AssistantDisplayContentBlock } from "./chat-assistant-content.js";
import {
  buildAssistantDisplayRewrite,
  splitAssistantMediaText,
} from "./chat-transcript-persistence.js";

const page = "file:///ws/hello.html";
const other = "file:///ws/other.html";
const data = "file:///ws/data.csv";
const chart = "file:///ws/chart.png";
const sentData = {
  type: "image",
  artifactId: "artifact_managed_data",
  url: "/api/chat/media/outgoing/agent%3Amain/data/full",
  alt: "data.csv",
  mimeType: "image/png",
};
const chartNotSaved = {
  type: "attachment_error",
  attachment: { code: "delivery-failed", kind: "image", label: "chart.png" },
};

async function display(
  authored: string,
  failures: Record<string, ReplyMediaFailureCode>,
  managed: Record<string, AssistantDisplayContentBlock> = {},
) {
  const failed = Object.entries(failures);
  const payload = applyPreparedReplyMedia(
    { text: splitMediaFromOutput(authored).text, mediaUrls: failed.map(([source]) => source) },
    failed.map(([source, code]) => ({
      source,
      outcome: { failure: { code, kind: "document", label: source.split("/").at(-1) ?? source } },
    })),
  );
  const reply = await buildAssistantReplyContent({
    sessionKey: "agent:main:webchat:direct:user",
    payloads: [payload],
  });
  const mediaBySource = new Map(reply.mediaBySource);
  for (const [source, block] of Object.entries(managed)) {
    mediaBySource.set(normalizeMediaReferenceForComparison(source), [block]);
  }
  return readAssistantDisplayContent(
    buildAssistantDisplayRewrite({
      message: { role: "assistant", content: [{ type: "text", text: authored }] },
      displayContent: [...(reply.persistedAssistantContent ?? []), ...Object.values(managed)],
      mediaBySource,
    }),
  );
}

it("keeps a resolved list caption once at the original media position", () => {
  const one = "art/one.png";
  const two = "other/two.png";
  const group = `${one} and ${two}`;
  const original = [{ type: "text", text: `Ready\nMEDIA:${group}\nDone` }];
  const first = { ...sentData, alt: "one.png" };
  const second = { ...sentData, alt: "two.png", artifactId: "artifact_managed_two" };
  const rewritten = buildAssistantDisplayRewrite({
    message: { role: "assistant", content: original },
    displayContent: [{ type: "text", text: "Ready\nand\nDone" }, first, second],
    mediaBySource: new Map([
      [group, [first, second]],
      [one, [first]],
      [two, [second]],
    ]),
    retainOriginalText: true,
  });
  expect(rewritten.content).toBe(original);
  expect(readAssistantDisplayContent(rewritten)).toEqual([
    { type: "text", text: "Ready" },
    first,
    second,
    { type: "text", text: "and\nDone" },
  ]);
});

it("keeps words in a joined filename when another attachment shares a path fragment", () => {
  const group = "art/one.png and other/two.png";
  const authored = `Ready\nMEDIA:${group}\nDone`;
  const rewritten = buildAssistantDisplayRewrite({
    message: { role: "assistant", content: [{ type: "text", text: authored }] },
    displayContent: [{ type: "text", text: "Ready\nDone" }, sentData, chartNotSaved],
    mediaBySource: new Map<string, AssistantDisplayContentBlock[]>([
      [group, [sentData]],
      ["art/one.png", [chartNotSaved]],
    ]),
    retainOriginalText: true,
  });
  expect(readAssistantDisplayContent(rewritten)).toEqual([
    { type: "text", text: "Ready" },
    sentData,
    { type: "text", text: "Done" },
    chartNotSaved,
  ]);
});

it("keeps a snapshot caption around its file exactly once", () => {
  const authored = `Intro\n\n[Data](${data})\n\nEnd`;
  const caption = splitMediaFromOutput(authored, { preserveTrailingWhitespace: true }).text;
  const rewritten = buildAssistantDisplayRewrite({
    message: { role: "assistant", content: [{ type: "text", text: authored }] },
    displayContent: [{ type: "text", text: caption }, sentData],
    mediaBySource: new Map([[normalizeMediaReferenceForComparison(data), [sentData]]]),
    retainOriginalText: true,
  });
  expect(readAssistantDisplayContent(rewritten)).toEqual([
    { type: "text", text: "Intro\n" },
    sentData,
    { type: "text", text: "End" },
  ]);
});

it("keeps inline file citations as authored text without attachment work", async () => {
  const authored = `Created [\`hello.html\`](${page}) — see [Data](${data}).`;
  expect(splitMediaFromOutput(authored).mediaUrls).toBeUndefined();
  expect(await display(authored, {})).toEqual([{ type: "text", text: authored }]);
});

it.each<[string, string[]]>([
  [`[Open](${page})\n## Results\n\nDone.`, [page]],
  [`[One](${page})  [Two](${other})`, [page, other]],
  ["[Open](sandbox:/ws/hello.html)", [page]],
])(
  "keeps file links the attachment policy cannot send as authored: %s",
  async (authored, sources) => {
    const failures = Object.fromEntries(
      sources.map((source): [string, ReplyMediaFailureCode] => [source, "unsupported-format"]),
    );
    expect(await display(authored, failures)).toEqual([{ type: "text", text: authored }]);
  },
);

it("keeps an unsendable link beside a sent attachment at its authored position", async () => {
  expect(
    await display(
      `[Page](${page}) [Data](${data})`,
      { [page]: "unsupported-format" },
      { [data]: sentData },
    ),
  ).toEqual([{ type: "text", text: `[Page](${page})` }, sentData]);
});

it("keeps an unsendable link when a sibling file could not be found", async () => {
  const shown = await display(`[Page](${page}) [Data](${data})`, {
    [page]: "unsupported-format",
    [data]: "file-not-found",
  });
  expect(shown[0]).toEqual({ type: "text", text: `[Page](${page})` });
  expect(shown.filter((block) => block.type === "attachment_error")).toEqual([
    expect.objectContaining({ attachment: expect.objectContaining({ code: "file-not-found" }) }),
  ]);
  expect(JSON.stringify(shown)).not.toContain(data);
});

it("reports a supported file that could not be saved instead of restoring its link", async () => {
  const shown = await display(
    `[Page](${page}) [Chart](${chart})`,
    { [page]: "unsupported-format" },
    { [chart]: chartNotSaved },
  );
  expect(shown).toEqual([{ type: "text", text: `[Page](${page})` }, chartNotSaved]);
});

it("keeps rejected media directives out of the restored text", async () => {
  expect(
    await display(`[Page](${page})\nMEDIA:media://inbound/image.png?token=value`, {
      [page]: "unsupported-format",
    }),
  ).toEqual([{ type: "text", text: `[Page](${page})` }]);
});

it("still reports a linked file that could not be found", async () => {
  const shown = await display(`[Open](${page})`, { [page]: "file-not-found" });
  expect(shown).toContainEqual(
    expect.objectContaining({
      type: "attachment_error",
      attachment: expect.objectContaining({ code: "file-not-found" }),
    }),
  );
  expect(JSON.stringify(shown)).not.toContain(page);
});

it("keeps consecutive spaces in a restored filename beside a sent attachment", async () => {
  const spaced = "file:///ws/my  page.html";
  const shown = await display(
    `[Page](<${spaced}>) [Data](${data})`,
    { [spaced]: "unsupported-format" },
    { [data]: sentData },
  );
  expect(shown).toEqual([{ type: "text", text: `[Page](<${spaced}>)` }, sentData]);
});

it("keeps links past the per-line attachment limit as authored text", () => {
  const csv = Array.from({ length: 50 }, (_, index) => `file:///ws/d${index + 1}.csv`);
  const prepared = new Map<string, AssistantDisplayContentBlock[]>([
    [page, [{ type: "attachment_error", attachment: { code: "unsupported-format" } }]],
    ...csv
      .slice(0, 49)
      .map((source): [string, AssistantDisplayContentBlock[]] => [source, [sentData]]),
  ]);
  const authored = [`[Page](${page})`, ...csv.map((source, index) => `[D${index + 1}](${source})`)];
  const { segments = [] } = splitAssistantMediaText(authored.join(" "), (source) =>
    prepared.get(source),
  );
  expect(segments.filter((segment) => segment.type === "media")).toHaveLength(49);
  expect(segments.at(0)).toEqual({ type: "text", text: authored[0] });
  expect(segments.at(-1)).toEqual({ type: "text", text: authored[50] });
});
