import { createServer, request as requestHttp, type IncomingMessage } from "node:http";
import { buffer as consumeBuffer } from "node:stream/consumers";
import { HttpStream } from "@microsoft/teams.apps/dist/http/http-stream.js";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { listenOnLoopback } from "../../test-support/hanging-loopback-server.js";
import { formatMSTeamsMarkdown } from "./format.js";
import { createTeamsReplyStreamController } from "./reply-stream-controller.js";

type TeamsLoopbackRequest = {
  scenario: string;
  type: string;
  text: string;
  status: number;
  entities?: unknown[];
  channelData?: { feedbackLoop?: { type: string } };
};

const acknowledgedPrefix = "a".repeat(4_000);
const completeReply = `${acknowledgedPrefix}${"b".repeat(200)}`;
const replacementReply = "provider-final replacement";
const presentation = {
  blocks: [{ type: "buttons" as const, buttons: [{ label: "Deploy", value: "deploy" }] }],
};
const requests: TeamsLoopbackRequest[] = [];
type ConnectorReply = { id?: string; error?: { message?: string } };

async function readJson<T>(message: IncomingMessage): Promise<T> {
  return JSON.parse((await consumeBuffer(message)).toString("utf8")) as T;
}

const provider = createServer((request, response) => {
  void readJson<Partial<Pick<TeamsLoopbackRequest, "type" | "text" | "entities" | "channelData">>>(
    request,
  )
    .then((activity) => {
      const scenario = request.url?.slice(1) ?? "";
      const priorScenarioRequests = requests.filter((entry) => entry.scenario === scenario).length;
      const rejected =
        ((scenario === "cancel-replacement" || scenario === "presentation-cancel") &&
          priorScenarioRequests > 0) ||
        (scenario === "presentation-close-failure" && activity.type === "message") ||
        (scenario === "cancel-close" && activity.type === "message") ||
        (scenario.startsWith("cancel-card-") && activity.type === "message") ||
        (scenario === "presentation-timeout" && priorScenarioRequests === 2) ||
        (activity.text?.length ?? 0) > 4_000 ||
        (scenario.startsWith("prefix-") &&
          !(activity.text ?? "").startsWith(lastAcceptedText(scenario)));
      const status = rejected ? 403 : 201;
      requests.push({
        scenario,
        type: activity.type ?? "",
        text: activity.text ?? "",
        status,
        ...(scenario.startsWith("presentation-") ? { entities: activity.entities } : {}),
        ...(scenario === "silent-completion"
          ? { entities: activity.entities, channelData: activity.channelData }
          : {}),
      });
      response.writeHead(status, { "content-type": "application/json" });
      const message =
        scenario === "presentation-timeout"
          ? "exceeded streaming time"
          : scenario.startsWith("cancel") || scenario === "presentation-cancel"
            ? "Content stream was canceled by user"
            : scenario.startsWith("prefix-")
              ? "Request streamed content should contain the previously streamed content"
              : "Message size too large";
      response.end(
        JSON.stringify(rejected ? { error: { message } } : { id: `stream-${scenario}` }),
      );
    })
    .catch((error: unknown) =>
      response.destroy(error instanceof Error ? error : new Error(String(error))),
    );
});

// Teams accepts a stream update only when it extends the text it last accepted.
function lastAcceptedText(scenario: string) {
  return (
    requests.findLast((entry) => entry.scenario === scenario && entry.status === 201)?.text ?? ""
  );
}

let providerUrl = "";

beforeAll(async () => {
  providerUrl = `http://127.0.0.1:${await listenOnLoopback(provider)}`;
});

afterAll(async () => {
  await provider[Symbol.asyncDispose]();
});

function createLoopbackController(
  scenario: string,
  msteamsConfig?: Parameters<typeof createTeamsReplyStreamController>[0]["msteamsConfig"],
) {
  const send = async (activity: Record<string, unknown>) => {
    const result = await new Promise<{
      status: number;
      body: ConnectorReply;
    }>((resolve, reject) => {
      const outgoing = requestHttp(
        `${providerUrl}/${scenario}`,
        { method: "POST", headers: { "content-type": "application/json" } },
        (response) => {
          void readJson<ConnectorReply>(response).then(
            (body) => resolve({ status: response.statusCode ?? 500, body }),
            reject,
          );
        },
      );
      outgoing.on("error", reject);
      outgoing.end(JSON.stringify(activity));
    });
    if (result.status < 200 || result.status >= 300) {
      throw Object.assign(new Error(result.body.error?.message ?? "Teams streaming failed"), {
        response: { status: result.status, data: result.body },
      });
    }
    return result.body;
  };
  const firstAcknowledgement = createDeferred<void>();
  const firstFlushFailure = createDeferred<void>();
  const logger = {
    child: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(() => firstFlushFailure.resolve()),
    info: vi.fn(),
    warn: vi.fn(() => {
      if (scenario.startsWith("cancel")) {
        firstFlushFailure.resolve();
      }
    }),
  };
  logger.child.mockReturnValue(logger);
  const stream = new HttpStream(
    {
      conversations: {
        createActivity: (_conversationId: string, activity: Record<string, unknown>) =>
          send(activity),
        updateActivity: (
          _conversationId: string,
          _activityId: string,
          activity: Record<string, unknown>,
        ) => send(activity),
      },
    } as never,
    {
      bot: { id: "28:loopback-bot", name: "OpenClaw" },
      conversation: { id: "loopback-conversation", conversationType: "personal" },
      activityId: "loopback-inbound",
    } as never,
    logger as never,
  );
  const acknowledgements: Array<{ id: string; text: string }> = [];
  stream.events.on("chunk", (activity) => {
    acknowledgements.push({ id: activity.id, text: activity.text ?? "" });
    firstAcknowledgement.resolve();
  });
  const controller = createTeamsReplyStreamController({
    allowProviderPreview: true,
    conversationType: "personal",
    context: { activity: { type: "message" }, stream } as never,
    feedbackLoopEnabled: scenario === "silent-completion",
    msteamsConfig,
  });
  return {
    acknowledgements,
    controller,
    firstAcknowledgement: firstAcknowledgement.promise,
    firstFlushFailure: firstFlushFailure.promise,
    logger,
    stream,
  };
}

function scenarioRequests(scenario: string) {
  return requests.filter((request) => request.scenario === scenario);
}

async function acknowledgedController(
  scenario: string,
  text = acknowledgedPrefix,
  acknowledged = text,
) {
  const harness = createLoopbackController(scenario);
  harness.controller.onPartialReply({ text });
  await harness.firstAcknowledgement;
  expect(harness.logger.error).not.toHaveBeenCalled();
  expect(harness.acknowledgements).toEqual([{ id: `stream-${scenario}`, text: acknowledged }]);
  return harness;
}

function receipt(scenario: string, content = acknowledgedPrefix) {
  return { visibleReplySent: true, content, messageId: `stream-${scenario}` };
}

function requestStatuses(scenario: string) {
  return scenarioRequests(scenario).map((request) => request.status);
}

function rejectedChunks(scenario: string) {
  return scenarioRequests(scenario).filter(
    ({ type, status }) => type === "typing" && status === 403,
  );
}

describe("Microsoft Teams SDK acknowledged stream fallback", () => {
  it.each([
    { mode: "partial", canceled: false, media: false },
    { mode: "progress", canceled: false, media: false },
    { mode: "partial", canceled: true, media: false },
    { mode: "progress", canceled: true, media: false },
    { mode: "partial", canceled: false, media: true },
    { mode: "partial", canceled: true, media: true },
  ] as const)(
    "settles $mode cards before releasing them (canceled=$canceled, media=$media)",
    async ({ mode, canceled, media }) => {
      const scenario = `${canceled ? "cancel-" : ""}card-${mode}${media ? "-media" : ""}`;
      const { controller, firstAcknowledgement, stream } = createLoopbackController(scenario, {
        streaming: { mode },
      });
      const text = "Choose an environment";
      const mediaUrl = "https://example.test/report.png";
      if (mode === "partial") {
        controller.onPartialReply({ text });
        await firstAcknowledgement;
      }
      expect(
        controller.preparePayload({ text, presentation, ...(media ? { mediaUrl } : {}) }),
      ).toEqual(media ? { text: undefined, mediaUrl } : undefined);
      if (mode === "progress") {
        await firstAcknowledgement;
      }

      await expect(controller.finalize()).resolves.toEqual({
        ...receipt(scenario, text),
        ...(canceled ? {} : { postNativePayloads: [{ text: undefined, presentation }] }),
      });
      expect(stream.canceled).toBe(canceled);
      expect(scenarioRequests(scenario).map((request) => [request.type, request.status])).toEqual([
        ["typing", 201],
        ...(mode === "partial" ? [["typing", 201]] : []),
        ["message", canceled ? 403 : 201],
      ]);
    },
  );

  it("closes the accepted preview after ingress returned without a final payload", async () => {
    const scenario = "silent-completion";
    const { controller, stream, firstAcknowledgement } = createLoopbackController(scenario);
    await stream.close();
    expect(scenarioRequests(scenario)).toEqual([]);
    controller.onPartialReply({ text: "Done **pending" });
    await firstAcknowledgement;
    await expect(controller.finalize()).resolves.toEqual(receipt(scenario, "Done"));
    const sent = scenarioRequests(scenario);
    expect(sent[0]).toMatchObject({ type: "typing", text: "Done", status: 201 });
    expect(sent.every(({ text, status }) => text === "Done" && status === 201)).toBe(true);
    expect(sent.filter(({ type }) => type === "message")).toEqual([
      expect.objectContaining({
        entities: expect.arrayContaining([
          expect.objectContaining({ additionalType: ["AIGeneratedContent"] }),
        ]),
        channelData: expect.objectContaining({ feedbackLoop: { type: "default" } }),
      }),
    ]);
  });

  it("keeps an SDK-closed preview closed when the turn finishes silently", async () => {
    const scenario = "already-closed";
    const { controller, stream, firstAcknowledgement } = createLoopbackController(scenario);
    controller.onPartialReply({ text: "Done" });
    await firstAcknowledgement;
    await stream.close();
    const sent = scenarioRequests(scenario);
    expect(sent.map(({ type }) => type)).toEqual(["typing", "message"]);
    await expect(controller.finalize()).resolves.toEqual(receipt(scenario, "Done"));
    expect(scenarioRequests(scenario)).toEqual(sent);
  });

  it("keeps a prefix that Teams accepts while a longer final is closing", async () => {
    const scenario = "late-size-limit";
    const { controller, acknowledgements } = createLoopbackController(scenario);
    controller.onPartialReply({ text: acknowledgedPrefix });
    expect(controller.preparePayload({ text: completeReply })).toBeUndefined();

    const finalizing = controller.finalize();
    expect(acknowledgements).toEqual([]);
    await expect(finalizing).resolves.toEqual({
      ...receipt(scenario),
      fallbackPayload: { text: "b".repeat(200) },
    });
    expect(acknowledgements).toEqual([{ id: `stream-${scenario}`, text: acknowledgedPrefix }]);
    expect(requestStatuses(scenario)).toEqual([201, 403, 403]);
  });

  it.each([
    ["mid-word", "Na", "Name | Age"],
    ["end-cell", "Order", "Order | Total"],
    ["aligned", "Order", "Order    | Total"],
    ["number", "Order", "Order # | Total"],
  ])("keeps a split first cell and converts the next table (%s)", async (id, partial, header) => {
    const scenario = `prefix-split-${id}`;
    const first = `${header}\n---|---\nAda | 42`;
    const next = "| Team | Status |\n| --- | --- |\n| A | Ready |";
    const text = `${first}\n\n${next}`;
    const expected = `${first}\n\n${formatMSTeamsMarkdown(next, "code")}`;
    const { controller } = await acknowledgedController(scenario, partial);
    expect(controller.preparePayload({ text })).toBeUndefined();

    await expect(controller.finalize()).resolves.toEqual({
      ...receipt(scenario, expected),
      logicalContent: text,
    });
    expect(requestStatuses(scenario)).toEqual([201, 201, 201]);
    expect(scenarioRequests(scenario).at(-1)).toMatchObject({ type: "message", text: expected });
  });

  it("redelivers only text not acknowledged by the real Teams SDK and HTTP provider", async () => {
    const { acknowledgements, controller, firstFlushFailure } =
      await acknowledgedController("size-limit");

    controller.onPartialReply({ text: completeReply });
    await firstFlushFailure;
    expect(rejectedChunks("size-limit")).toHaveLength(1);
    expect(acknowledgements).toEqual([{ id: "stream-size-limit", text: acknowledgedPrefix }]);
    expect(controller.preparePayload({ text: completeReply })).toBeUndefined();

    await expect(controller.finalize()).resolves.toEqual({
      ...receipt("size-limit"),
      fallbackPayload: { text: "b".repeat(200) },
    });
    expect(rejectedChunks("size-limit")).toHaveLength(2);
  });

  it.each(["cancel", "cancel-close"] as const)("honors HTTP Stop during %s", async (scenario) => {
    const { controller, firstFlushFailure, stream } = await acknowledgedController(scenario);
    if (scenario === "cancel") {
      controller.onPartialReply({ text: completeReply });
      await firstFlushFailure;
      await stream.close();
      expect(stream.canceled).toBe(true);
    }
    expect(
      controller.preparePayload({
        text: scenario === "cancel" ? completeReply : acknowledgedPrefix,
      }),
    ).toBeUndefined();
    await expect(controller.finalize()).resolves.toEqual(receipt(scenario));
    expect(stream.canceled).toBe(true);
    if (scenario === "cancel-close") {
      expect(controller.wasCanceled()).toBe(true);
      expect(controller.preparePayload({ text: "must not send" })).toBeUndefined();
      expect(scenarioRequests(scenario).map((request) => [request.type, request.status])).toEqual([
        ["typing", 201],
        ["typing", 201],
        ["message", 403],
      ]);
    } else {
      expect(scenarioRequests(scenario)).toHaveLength(2);
    }
  });

  it.each(["replacement", "cancel-replacement"] as const)(
    "settles a divergent preview: %s",
    async (scenario) => {
      const { acknowledgements, controller, stream } = await acknowledgedController(scenario);
      const canceled = scenario === "cancel-replacement";
      const mediaUrl = `https://example.test/${canceled ? "must-not-send" : "replacement"}.png`;
      controller.onPartialReply({ text: replacementReply });
      expect(
        controller.preparePayload({ text: replacementReply, mediaUrl, presentation }),
      ).toBeUndefined();
      await expect(controller.finalize()).resolves.toEqual(
        canceled
          ? receipt(scenario)
          : {
              ...receipt(scenario, replacementReply),
              logicalContent: replacementReply,
              postNativePayloads: [{ text: undefined, mediaUrl, presentation }],
            },
      );
      if (canceled) {
        expect(stream.canceled).toBe(true);
      }
      expect(acknowledgements).toEqual([
        { id: `stream-${scenario}`, text: acknowledgedPrefix },
        ...(canceled ? [] : [{ id: `stream-${scenario}`, text: replacementReply }]),
      ]);
      expect(scenarioRequests(scenario)).toHaveLength(canceled ? 2 : 3);
    },
  );
});

describe("Teams partial streams with formatted Markdown", () => {
  it("extends a growing heading through a media-only final", async () => {
    const scenario = "heading-media";
    const { controller, firstAcknowledgement } = createLoopbackController(scenario);
    controller.onPartialReply({ text: "# Deploy" });
    await firstAcknowledgement;
    controller.onPartialReply({ text: "# Deployment complete" });
    const image = { mediaUrl: "https://example.test/image.png" };
    expect(controller.preparePayload(image)).toEqual(image);
    const result = await controller.finalize();
    const content = "**Deployment complete**";
    expect(result).toMatchObject({
      ...receipt(scenario, content),
      logicalContent: "# Deployment complete",
    });
    const sent = scenarioRequests(scenario);
    expect(sent.every((entry) => entry.status === 201 && content.startsWith(entry.text))).toBe(
      true,
    );
    expect(sent.filter(({ type }) => type === "message")).toEqual([
      expect.objectContaining({ text: content }),
    ]);
  });

  it.each([
    ["continuing", "Steps:\n- Call\n- Book"],
    ["held", "* Book"],
    ["indented", "  * Book"],
    ["punctuation", "Deployment complete!"],
    ["duration", "The migration takes ~5 minutes."],
    ["address", "Read https://example.test/__details"],
    ["glob", "Copy src/**/file.ts"],
    ["interval", "The interval is (0, 5] seconds."],
    ["index", "Choose [0, 5) as the range."],
    ["calculation", "Result: 2*3 = 6."],
    ["wildcard", "Use a *nix system."],
    ["quote", "> Deployment complete!"],
    ["escape", String.raw`Ready \*at last\*!`],
    ["nested", "**Ready _to_ [deploy](https://example.test)**"],
    ["code", "Ready `**literal`!"],
    ["escaped-code", "Done \\`literal"],
    ["nested-link", "Done [read](https://example.test/a(b))"],
    ["escaped-separator", String.raw`Done [read]\(later`],
    ["ordered", "1. First\n2. Second"],
  ])("settles complete Markdown with an attachment (%s)", async (kind, text) => {
    const scenario = "prefix-list-" + kind;
    const { controller } = createLoopbackController(scenario);
    controller.onPartialReply({ text });
    const image = { mediaUrl: "https://example.test/image.png" };
    expect(controller.preparePayload(image)).toEqual(image);
    const expected = formatMSTeamsMarkdown(text, "code");
    await expect(controller.finalize()).resolves.toMatchObject(receipt(scenario, expected));
    const sent = scenarioRequests(scenario);
    expect(sent.every((entry) => entry.status === 201 && expected.startsWith(entry.text))).toBe(
      true,
    );
    expect(sent.filter(({ type }) => type === "message")).toEqual([
      expect.objectContaining({ text: expected }),
    ]);
  });

  it.each([
    ["inline", "Done `a*b`"],
    ["leading", "`a*b`"],
    ["nested", "Done ``one ` a*b``"],
  ])("preserves complete inline code when a tool ends the turn (%s)", async (kind, text) => {
    const scenario = "tool-end-" + kind;
    const { controller } = createLoopbackController(scenario);
    const expected = formatMSTeamsMarkdown(text, "code");
    controller.onPartialReply({ text });
    expect(await controller.settlePreview()).toBe(`stream-${scenario}`);
    expect(controller.takeUnreportedPreview()).toEqual({
      visibleReplySent: true,
      content: expected,
      messageIds: [`stream-${scenario}`],
    });
    expect(controller.takeUnreportedPreview()).toBeUndefined();
    expect(scenarioRequests(scenario).filter(({ type }) => type === "message")).toEqual([
      expect.objectContaining({ status: 201, text: expected }),
    ]);
  });

  it.each([
    ["list", "- Call", "• Call"],
    ["quote", "> Call", "> Call"],
    ["mention", "@[Avery](29:demo)", "<at>Avery</at>"],
    ["unfinished", "**checking", ""],
    ["image-label", "![plot", ""],
    ["literal-label", "`@[sample`", "`@[sample`"],
  ])("closes a tool-ended preview with only complete text (%s)", async (kind, tail, rendered) => {
    const scenario = "tool-tail-" + kind;
    const { controller, firstAcknowledgement } = createLoopbackController(scenario);
    controller.onPartialReply({ text: "Intro" });
    await firstAcknowledgement;
    controller.onPartialReply({ text: "Intro\n\n" + tail });

    const expected = rendered ? "Intro\n\n" + rendered : "Intro";
    const id = "stream-" + scenario;
    expect(await controller.settlePreview()).toBe(id);
    expect(controller.takeUnreportedPreview()).toEqual({
      visibleReplySent: true,
      messageIds: [id],
      content: expected,
    });
    expect(controller.takeUnreportedPreview()).toBeUndefined();
    const sent = scenarioRequests(scenario);
    expect(sent.every(({ text, status }) => status === 201 && expected.startsWith(text))).toBe(
      true,
    );
    expect(sent.filter(({ type }) => type === "message")).toEqual([
      expect.objectContaining({ text: expected }),
    ]);
  });

  it("settles a held Teams mention with its entity on an attachment-only final", async () => {
    const scenario = "presentation-mention";
    const { controller } = createLoopbackController(scenario);
    const text = "@[Avery](29:demo)";
    controller.onPartialReply({ text });
    const image = { mediaUrl: "https://example.test/image.png" };
    expect(controller.preparePayload(image)).toEqual(image);
    const content = "<at>Avery</at>";
    await expect(controller.finalize()).resolves.toMatchObject({
      ...receipt(scenario, content),
      logicalContent: text,
    });
    expect(scenarioRequests(scenario).filter(({ type }) => type === "message")).toEqual([
      expect.objectContaining({
        text: content,
        entities: expect.arrayContaining([
          expect.objectContaining({ type: "mention", mentioned: { id: "29:demo", name: "Avery" } }),
        ]),
      }),
    ]);
  });

  it("holds the whole table while a first cell can still widen earlier rows", async () => {
    const scenario = "prefix-table-row";
    const { controller, firstAcknowledgement } = createLoopbackController(scenario);
    const table = "Totals:\n\n| Name | Age |\n| --- | --- |\nAda";
    controller.onPartialReply({ text: table });
    await firstAcknowledgement;
    expect(scenarioRequests(scenario)[0]?.text).toBe("Totals:");
    const rows = table + " | 42\nAlexandra | 105";
    controller.onPartialReply({ text: rows });
    const text = rows + "\n\nAll rows counted.";
    controller.onPartialReply({ text });
    expect(controller.preparePayload({ text })).toBeUndefined();
    const expected = formatMSTeamsMarkdown(text, "code");
    await expect(controller.finalize()).resolves.toMatchObject(receipt(scenario, expected));
    const sent = scenarioRequests(scenario);
    expect(sent.every((entry) => entry.status === 201 && expected.startsWith(entry.text))).toBe(
      true,
    );
    expect(sent.at(-1)).toMatchObject({ type: "message", text: expected });
  });

  it.each([
    ["dash", "Done —**pending", "Done"],
    ["parenthesis", "Done (**pending", "Done"],
    ["quote", "Done “__pending", "Done"],
    ["code", "Done `run later", "Done"],
    ["mismatched", "Done ``run `later`", "Done"],
    ["link", "Done [read](https://example.test/a(b)", "Done"],
    ["emoji", "Done **✅ pending", "Done"],
    ["punctuation", "Done __!pending", "Done"],
    ["escaped", String.raw`Done \*\*✅ pending`, String.raw`Done \*\*✅ pending`],
  ])("keeps unfinished markup out of attachment replies (%s)", async (kind, text, expected) => {
    const scenario = "prefix-attachment-" + kind;
    const { controller } = await acknowledgedController(scenario, text, "Done");
    const image = { mediaUrl: "https://example.test/image.png" };
    expect(controller.preparePayload(image)).toEqual(image);
    await expect(controller.finalize()).resolves.toMatchObject(receipt(scenario, expected));
    const sent = scenarioRequests(scenario);
    expect(sent.every((entry) => entry.status === 201 && expected.startsWith(entry.text))).toBe(
      true,
    );
    expect(sent.filter(({ type }) => type === "message")).toEqual([
      expect.objectContaining({ text: expected }),
    ]);
  });

  it("streams the final message's formatting so Teams accepts every update", async () => {
    const scenario = "prefix-format";
    const reply =
      "# Totals\n\n| Region | Sales |\n| --- | --- |\n| East | 10 |\n\n* East is up\n* West is flat\nAll regions reported.";
    const expected = formatMSTeamsMarkdown(reply, "code");
    const { controller } = createLoopbackController(scenario);
    for (let end = 1; end < reply.length; end += 5) {
      controller.onPartialReply({ text: reply.slice(0, end) });
    }
    controller.onPartialReply({ text: reply });
    expect(controller.preparePayload({ text: reply })).toBeUndefined();

    const result = await controller.finalize();

    const sent = scenarioRequests(scenario);
    expect(sent.map((request) => request.status).every((status) => status === 201)).toBe(true);
    expect(sent.filter((request) => request.type === "typing").length).toBeGreaterThan(0);
    expect(sent.every((request) => expected.startsWith(request.text))).toBe(true);
    expect(sent.at(-1)).toMatchObject({ type: "message", text: expected });
    expect(result).toMatchObject({ visibleReplySent: true, content: expected });
    expect(result).not.toHaveProperty("fallbackPayload");
  });
});

describe("Teams native final text preparation", () => {
  it("preserves required AI metadata when the SDK completes a timed-out stream by update", async () => {
    const { controller, firstAcknowledgement } = createLoopbackController("presentation-timeout");
    controller.onPartialReply({ text: "# Status\n" });
    await firstAcknowledgement;
    const text = "# Status\nAll good";
    controller.onPartialReply({ text });
    controller.preparePayload({ text });
    await expect(controller.finalize()).resolves.toMatchObject({ visibleReplySent: true });
    const final = requests.findLast((request) => request.scenario === "presentation-timeout");
    expect(final?.text).toBe("**Status**\n\nAll good");
    expect(final?.entities).toEqual(
      expect.arrayContaining([
        {
          type: "https://schema.org/Message",
          "@type": "Message",
          "@context": "https://schema.org",
          "@id": "",
          additionalType: ["AIGeneratedContent"],
        },
      ]),
    );
    expect(requestStatuses("presentation-timeout")).toEqual([201, 201, 403, 201]);
  });

  it.each(["presentation-close-failure", "presentation-cancel"] as const)(
    "preserves acknowledged text across %s",
    async (scenario) => {
      const canceled = scenario === "presentation-cancel";
      const text = canceled
        ? "# Deployment status\n"
        : "# Deployment status\n\n@[Alex](11111111-2222-3333-4444-555555555555)";
      const { controller } = await acknowledgedController(scenario, text, "**Deployment status**");
      controller.preparePayload({ text, presentation });
      await expect(controller.finalize()).resolves.toEqual({
        ...receipt(
          scenario,
          canceled ? "**Deployment status**" : "**Deployment status**\n\n<at>Alex</at>",
        ),
        ...(canceled
          ? {}
          : { logicalContent: text, fallbackPayload: { text: undefined, presentation } }),
      });
      expect(requestStatuses(scenario)).toEqual(canceled ? [201, 403] : [201, 201, 403]);
    },
  );
});

it("separates informative plan rows at the SDK HTTP boundary", async () => {
  const scenario = "informative-plan-rows";
  const { controller, firstAcknowledgement } = createLoopbackController(scenario, {
    streaming: { mode: "progress", progress: { label: "Working", toolProgress: true } },
  });
  await controller.pushPlanProgress([
    { step: "Check account", status: "completed" },
    { step: "Search records", status: "in_progress" },
  ]);
  await firstAcknowledgement;
  const update = requests.find((request) => request.scenario === scenario);
  controller.preparePayload({ text: "Final answer\n\nSecond paragraph" });
  await controller.finalize();
  expect(update?.text).toContain("Check account");
  expect(update?.text).toContain("Search records");
  expect(update?.text).not.toMatch(/[\r\n]/u);
  expect(update?.text).toContain(" · ");
  expect(
    requests.findLast((request) => request.scenario === scenario && request.type === "message")
      ?.text,
  ).toBe("Final answer\n\nSecond paragraph");
});
