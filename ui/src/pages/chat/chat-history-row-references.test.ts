import { expect, it, vi } from "vitest";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { requestSharedHistory } from "./chat-history-request.ts";

const row = (id: string) => ({ role: "assistant", content: id, __openclaw: { id } });

type HistoryParams = { knownState?: { messages?: string[] } };

function historyClient(answer: (params: HistoryParams) => Promise<unknown>) {
  const request = vi.fn(async (_method: string, params: HistoryParams) => answer(params));
  const connection = { request, connectionGeneration: 1 };
  return { request, connection, client: connection as unknown as GatewayBrowserClient };
}

function reader(client: GatewayBrowserClient, owner = {}) {
  return async (sessionKey = "agent:main:claude") => {
    const page = await requestSharedHistory(
      null,
      client,
      sessionKey,
      "chat.history",
      sessionKey,
      undefined,
      owner,
      { isCurrent: () => true },
    );
    return "messages" in page ? page : undefined;
  };
}

it("puts back the history rows it already received", async () => {
  const pages: unknown[] = [
    {
      messages: [row("a"), row("b")],
      activity: [{ messageId: "b", items: ["tool"] }],
      stateRevision: { messages: ["A", "B"] },
    },
    {
      messages: [1, row("c")],
      activity: [{ messageId: "b", items: ["tool", "note"] }],
      stateRevision: { messages: ["B", "C"] },
    },
    { messages: [0, 1], stateRevision: { messages: ["B", "C"] } },
    { messages: [row("x")], stateRevision: { messages: ["X"] } },
    { messages: [row("x")], stateRevision: { messages: ["X"] } },
  ];
  const { request, connection, client } = historyClient(async () => pages.shift());
  const read = reader(client);
  await read();
  const second = await read();
  expect(second?.messages).toEqual([{ ...row("b"), activity: ["tool", "note"] }, row("c")]);
  expect(second?.stateRevision).toEqual({});
  await expect(read().then((page) => page?.messages)).resolves.toEqual([row("b"), row("c")]);
  await expect(read("agent:main:other").then((page) => page?.messages)).resolves.toEqual([
    row("x"),
  ]);
  connection.connectionGeneration = 2;
  await read("agent:main:other");
  expect(request.mock.calls.map(([, params]) => params.knownState)).toEqual([
    {},
    { messages: ["A", "B"] },
    { messages: ["B", "C"] },
    {},
    {},
  ]);
});

it("resolves overlapping answers against the rows each request named", async () => {
  const answers: Array<(page: unknown) => void> = [];
  const { client } = historyClient((params) =>
    params.knownState?.messages
      ? new Promise((resolve) => {
          answers.push(resolve);
        })
      : Promise.resolve({
          messages: [row("a"), row("b")],
          stateRevision: { messages: ["A", "B"] },
        }),
  );
  const read = reader(client);
  await read();
  const older = read();
  const newer = read();
  await vi.waitFor(() => expect(answers).toHaveLength(2));
  answers[1]!({ messages: [0, 1, row("c")], stateRevision: { messages: ["A", "B", "C"] } });
  await expect(newer.then((page) => page?.messages)).resolves.toEqual([
    row("a"),
    row("b"),
    row("c"),
  ]);
  answers[0]!({ messages: [1], stateRevision: { messages: ["B"] } });
  await expect(older.then((page) => page?.messages)).resolves.toEqual([row("b")]);
});

it("reads the full page again when an answer names a row it never sent", async () => {
  const { request, client } = historyClient(async (params) =>
    params.knownState?.messages
      ? { messages: [5], stateRevision: { messages: ["F"] } }
      : { messages: [row("a")], stateRevision: { messages: ["A"] } },
  );
  const read = reader(client);
  await read();
  await expect(read().then((page) => page?.messages)).resolves.toEqual([row("a")]);
  expect(request.mock.calls.map(([, params]) => params.knownState)).toEqual([
    {},
    { messages: ["A"] },
    {},
  ]);
});
