import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { createMatrixQaClient } from "../substrate/client.js";
import { findMatrixQaProvisionedRoom } from "../substrate/topology.js";
import type { MatrixQaScenarioContext } from "./scenario-runtime-shared.js";
import type { MatrixQaScenarioExecution } from "./scenario-types.js";

const SEEDED_MESSAGES = 12;
const PAGE_LIMIT = 5;
const MAX_PAGES = 10;

type ReadPage = { ids: string[]; nextBatch?: string; nextPageToken?: string };

export async function runReadPaginationScenario(context: MatrixQaScenarioContext) {
  const gatewayCall = context.gatewayCall;
  assert(gatewayCall, "Matrix read pagination requires the child Gateway RPC client");
  assert(context.sutAccountId, "Matrix read pagination requires an explicit SUT account");
  const room = findMatrixQaProvisionedRoom(context.topology, "read-pagination");
  assert.equal(room.encrypted, false, "the pagination proof uses an unencrypted synthetic room");
  const completed: string[] = [];
  const marker = `MATRIX_READ_PAGINATION_${randomUUID()}`;
  const call = (params: Record<string, unknown>) =>
    gatewayCall("message.action", {
      channel: "matrix",
      accountId: context.sutAccountId,
      action: "read",
      params: { roomId: room.roomId, ...params },
      idempotencyKey: randomUUID(),
    });
  const read = async (params: Record<string, unknown>): Promise<ReadPage> => {
    const result = await call(params);
    assert(isRecord(result), "Matrix read result must be an object");
    assert.equal(result.ok, true, "Matrix read must succeed");
    assert(Array.isArray(result.messages), "Matrix read must return messages");
    return {
      ids: result.messages.flatMap((entry) =>
        isRecord(entry) && typeof entry.body === "string" && entry.body.startsWith(marker)
          ? [String(entry.eventId)]
          : [],
      ),
      nextBatch: typeof result.nextBatch === "string" ? result.nextBatch : undefined,
      nextPageToken: typeof result.nextPageToken === "string" ? result.nextPageToken : undefined,
    };
  };
  const rejection = async (params: Record<string, unknown>) => {
    const error = await call(params).then(
      () => undefined,
      (err: unknown) => err,
    );
    assert(error instanceof Error, `Matrix read must reject ${JSON.stringify(params)}`);
    return error.message;
  };

  try {
    const sut = createMatrixQaClient({
      accessToken: context.sutAccessToken,
      baseUrl: context.baseUrl,
    });
    const seeded: string[] = [];
    for (let index = 1; index <= SEEDED_MESSAGES; index += 1) {
      seeded.push(
        await sut.sendTextMessage({
          roomId: room.roomId,
          body: `${marker} ${String(index).padStart(2, "0")}`,
        }),
      );
    }
    const newestFirst = seeded.toReversed();
    completed.push(`seeded=${SEEDED_MESSAGES}`);

    const first = await read({ limit: PAGE_LIMIT });
    const pages: ReadPage[] = [first];
    assert.deepEqual(first.ids, newestFirst.slice(0, PAGE_LIMIT), "first page is the newest");
    assert(first.nextPageToken, "first page must return nextPageToken");
    assert(first.nextBatch, "first page must still return nextBatch");
    assert(
      !first.nextPageToken.includes(first.nextBatch),
      "nextPageToken must not expose the raw batch token",
    );
    while (pages.at(-1)?.nextPageToken) {
      assert(pages.length < MAX_PAGES, "pageToken paging must terminate");
      pages.push(await read({ limit: PAGE_LIMIT, pageToken: pages.at(-1)?.nextPageToken }));
    }
    assert.deepEqual(
      pages.flatMap((page) => page.ids),
      newestFirst,
      "pageToken pages must cover every seeded message once, newest to oldest",
    );
    completed.push(`pageToken pages=${pages.map((page) => page.ids.length).join("+")}`);

    const viaBefore = await read({ limit: PAGE_LIMIT, before: first.nextBatch });
    assert.deepEqual(viaBefore.ids, pages[1]?.ids, "before=nextBatch matches pageToken page 2");
    completed.push("before=nextBatch matches pageToken");

    const forward = await read({ limit: PAGE_LIMIT, after: first.nextBatch });
    assert.equal(forward.nextPageToken, undefined, "after reads must not return nextPageToken");
    completed.push("after read returns no nextPageToken");

    const raw = await rejection({ limit: PAGE_LIMIT, pageToken: first.nextBatch });
    assert.match(raw, /must be the nextPageToken from a previous read/);
    const mixed = await rejection({
      limit: PAGE_LIMIT,
      pageToken: first.nextPageToken,
      before: first.nextBatch,
    });
    assert.match(mixed, /pageToken or before\/after, not both/);
    completed.push("raw nextBatch and mixed cursors rejected");

    return {
      details: ["Matrix read pageToken paging verified on a live homeserver.", ...completed].join(
        "\n",
      ),
    } satisfies MatrixQaScenarioExecution;
  } catch (error) {
    throw new Error(`Matrix read pagination failed; completed: ${completed.join(", ") || "none"}`, {
      cause: error,
    });
  }
}
