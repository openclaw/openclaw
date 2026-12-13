import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { afterEach, expect, it } from "vitest";
import { closeQaHttpServer, startQaBusServer } from "./bus-server.js";
import { createQaBusState } from "./bus-state.js";
import { createQaGatewayChild } from "./gateway-child.js";
import { startQaMockOpenAiServer } from "./providers/mock-openai/server.js";
import { fetchOkJson } from "./providers/mock-openai/server.test-harness.js";
import { readQaMockRequestCursor } from "./providers/shared/debug-request-cursor.js";
import type { QaMockRequestSnapshot } from "./providers/shared/types.js";
import { createQaChannelTransport } from "./qa-channel-transport.js";

const repoRoot = path.resolve(import.meta.dirname, "../../..");
const COMPLETION_OUTPUT = "QA-OWNER-COMPLETION-OUTPUT-";
const FOLLOWUP = "WAKE-FOLLOWUP-MARK please also check the docs";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
});

function itemText(item: unknown): string {
  if (!isRecord(item)) {
    return "";
  }
  const content = item.content;
  if (typeof content === "string") {
    return content;
  }
  return Array.isArray(content)
    ? content
        .map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : ""))
        .join("\n")
    : "";
}

function isFirstWakeRequest(input: unknown): boolean {
  if (!Array.isArray(input)) {
    return false;
  }
  for (let index = input.length - 1; index >= 0; index -= 1) {
    const item: unknown = input[index];
    if (isRecord(item) && item.type === "function_call_output") {
      return false;
    }
    if (isRecord(item) && item.role === "user") {
      return itemText(item).includes(COMPLETION_OUTPUT);
    }
  }
  return false;
}

async function holdFirstWakeRequest(baseUrl: string) {
  let held = false;
  const reached = createDeferred<void>();
  const release = createDeferred<void>();
  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.from(chunk));
      }
      const body = Buffer.concat(chunks).toString();
      const parsed: unknown = body ? JSON.parse(body) : undefined;
      if (!held && isRecord(parsed) && isFirstWakeRequest(parsed.input)) {
        held = true;
        reached.resolve();
        await release.promise;
      }
      const response = await fetch(`${baseUrl}${req.url}`, {
        method: req.method,
        headers: {
          "content-type": "application/json",
          ...(typeof req.headers.session_id === "string"
            ? { session_id: req.headers.session_id }
            : {}),
        },
        ...(req.method === "POST" ? { body } : {}),
      });
      const bytes = Buffer.from(await response.arrayBuffer());
      res.writeHead(response.status, {
        "content-type": response.headers.get("content-type") ?? "application/json",
      });
      res.end(bytes);
    })().catch((error: unknown) => {
      res.writeHead(500).end(String(error));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("wake hold has no port");
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    reached: reached.promise,
    release: () => release.resolve(),
    stop: async () => {
      release.resolve();
      await closeQaHttpServer(server);
    },
  };
}

it.skipIf(process.platform === "win32").each([
  {
    name: "owner joins the visible wake turn in a direct chat",
    sender: "qa-operator",
    kind: "direct" as const,
    restriction: "none" as const,
    expectJoin: true,
  },
  {
    name: "owner joins the visible wake turn in a group",
    sender: "qa-operator",
    kind: "group" as const,
    restriction: "none" as const,
    expectJoin: true,
  },
  {
    name: "non-owner joins their own visible wake turn",
    sender: "alice",
    kind: "group" as const,
    restriction: "none" as const,
    expectJoin: true,
  },
  {
    name: "sender-restricted requester waits for one ordinary followup turn",
    sender: "alice",
    kind: "group" as const,
    restriction: "sender" as const,
    expectJoin: false,
  },
  {
    name: "group-restricted owner waits for one ordinary followup turn",
    sender: "qa-operator",
    kind: "group" as const,
    restriction: "group" as const,
    expectJoin: false,
  },
])(
  "$name",
  async ({ sender, kind, restriction, expectJoin }) => {
    const restricted = restriction !== "none";
    const state = createQaBusState();
    const transport = createQaChannelTransport(state);
    const bus = await startQaBusServer({ state });
    cleanups.push(() => bus.stop());
    const mock = await startQaMockOpenAiServer();
    cleanups.push(() => mock.stop());
    const hold = await holdFirstWakeRequest(mock.baseUrl);
    cleanups.push(() => hold.stop());
    const owner = createQaGatewayChild();
    cleanups.push(async () => {
      expect((await owner.stop()).errors).toEqual([]);
    });
    const conversation = { id: kind === "group" ? "wake-steer-room" : sender, kind };
    const gateway = await owner.start({
      repoRoot,
      providerBaseUrl: `${hold.baseUrl}/v1`,
      providerMode: "mock-openai",
      forcedRuntime: "openclaw",
      transport,
      transportBaseUrl: bus.baseUrl,
      controlUiEnabled: false,
      mutateConfig: (cfg) => ({
        ...cfg,
        plugins: {
          ...cfg.plugins,
          slots: { ...cfg.plugins?.slots, memory: "none" },
          entries: {
            ...cfg.plugins?.entries,
            acpx: { enabled: false },
            "memory-core": { enabled: false },
          },
        },
        channels: {
          ...cfg.channels,
          "qa-channel": {
            ...cfg.channels?.["qa-channel"],
            groupPolicy: "open",
            groups: {
              [conversation.id]: {
                requireMention: false,
                ...(restriction === "sender"
                  ? { toolsBySender: { "id:alice": { deny: ["browser"] } } }
                  : {}),
                ...(restriction === "group" ? { tools: { deny: ["browser"] } } : {}),
              },
            },
          },
        },
      }),
    });
    await transport.waitReady({ gateway });
    const cursor = readQaMockRequestCursor(
      await fetchOkJson(`${mock.baseUrl}/debug/request-cursor`),
    );
    const inbound = { accountId: transport.accountId, conversation, senderId: sender };
    const outbound = () =>
      state
        .getSnapshot()
        .messages.filter((message) => message.direction === "outbound")
        .map((message) => message.text);
    await transport.sendInbound({ ...inbound, text: "Owner completion QA check: job=wakesteer" });
    await transport.waitForCondition(
      async () =>
        outbound().some((text) => text.includes("QA-OWNER-COMPLETION-STARTED")) ? true : undefined,
      120_000,
      25,
    );
    await hold.reached;
    await transport.sendInbound({ ...inbound, text: FOLLOWUP });
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 3_000);
    });
    hold.release();
    await transport.waitForCondition(
      async () =>
        outbound().filter((text) => text.includes("QA-OWNER-COMPLETION-DONE")).length >= 1
          ? true
          : undefined,
      120_000,
      25,
    );
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10_000);
    });
    const requests = await fetchOkJson<QaMockRequestSnapshot[]>(
      `${mock.baseUrl}/debug/requests?after=${cursor}`,
    );
    const inputItems = (request: QaMockRequestSnapshot): unknown[] =>
      Array.isArray(request.body.input) ? request.body.input : [];
    const toolNames = (request: QaMockRequestSnapshot) =>
      Array.isArray(request.body.tools)
        ? request.body.tools
            .map((tool: unknown) =>
              isRecord(tool) && typeof tool.name === "string" ? tool.name : "",
            )
            .toSorted()
        : [];
    const followupIndex = (request: QaMockRequestSnapshot) =>
      inputItems(request).findIndex(
        (item) =>
          isRecord(item) && item.role === "user" && itemText(item).includes("WAKE-FOLLOWUP-MARK"),
      );
    const doneBefore = (request: QaMockRequestSnapshot, index: number) =>
      inputItems(request)
        .slice(0, index)
        .some(
          (item) =>
            isRecord(item) &&
            item.role === "assistant" &&
            itemText(item).includes("QA-OWNER-COMPLETION-DONE"),
        );
    const firstTurn = requests[0]!;
    const firstFollowup = requests.find((request) => followupIndex(request) >= 0);
    const wakeRequest = requests.find((request) => isFirstWakeRequest(request.body.input));
    const last = requests.at(-1)!;
    const doneReplies = outbound().filter((text) => text.includes("QA-OWNER-COMPLETION-DONE"));
    const summary = {
      restricted,
      requests: requests.length,
      followupSeen: Boolean(firstFollowup),
      followupAfterWakeReply: firstFollowup
        ? doneBefore(firstFollowup, followupIndex(firstFollowup))
        : null,
      followupCopiesInFinalInput: inputItems(last).filter(
        (item) =>
          isRecord(item) && item.role === "user" && itemText(item).includes("WAKE-FOLLOWUP-MARK"),
      ).length,
      doneReplies: doneReplies.length,
      ordinaryTools: toolNames(firstTurn).length,
      followupTools: firstFollowup ? toolNames(firstFollowup).length : null,
      wakeTools: wakeRequest ? toolNames(wakeRequest).length : null,
      wakeToolsMatchProducer: wakeRequest
        ? JSON.stringify(toolNames(wakeRequest)) === JSON.stringify(toolNames(firstTurn))
        : null,
      sameToolList: firstFollowup
        ? JSON.stringify(toolNames(firstFollowup)) === JSON.stringify(toolNames(firstTurn))
        : null,
      outbound: outbound().map((text) => text.slice(0, 60)),
    };
    await writeFile(
      `/tmp/wake-steer-${sender}-${kind}-${restriction}.json`,
      JSON.stringify({ ...summary, sender, kind, restriction }),
    ).catch(() => {});
    expect(JSON.stringify(inputItems(firstTurn))).toContain("Owner completion QA check");
    expect(firstFollowup).toBeDefined();
    expect(summary.wakeToolsMatchProducer).toBe(true);
    expect(summary.followupCopiesInFinalInput).toBe(1);
    if (!expectJoin) {
      expect(summary.followupAfterWakeReply).toBe(true);
      expect(doneReplies).toHaveLength(2);
      expect(summary.sameToolList).toBe(true);
    } else {
      expect(summary.followupAfterWakeReply).toBe(false);
      expect(doneReplies).toHaveLength(1);
    }
  },
  300_000,
);
