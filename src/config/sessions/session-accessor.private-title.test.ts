import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import {
  applySessionEntryPatch,
  getSessionEntryAsync,
} from "../../plugin-sdk/session-store-runtime.js";
import { closeOpenClawAgentDatabasesAsync } from "../../state/openclaw-agent-db.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import {
  loadSessionEntry,
  recordInboundSessionMeta,
  replaceSessionEntry,
  updateSessionLastRouteInScope,
} from "./session-accessor.js";
import { directThreadTitleRef } from "./thread-title.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(async () => {
  await closeOpenClawAgentDatabasesAsync();
  await closeStateDatabaseForTest();
});

const address = { channel: "telegram", accountId: "default", peerId: "42001", threadId: 77 };
const bot = "123456";
const replacement = "654321";
const endpoint = `${bot}.${"a".repeat(32)}`;

function fixture() {
  const scope = {
    sessionKey: "agent:main:main:thread:42001:77",
    storePath: path.join(dirs.make("private-title-"), "sessions.json"),
  };
  const ctx = {
    Provider: address.channel,
    AccountId: address.accountId,
    ChatType: "direct" as const,
    From: "telegram:direct:42001",
    To: "telegram:42001",
    MessageThreadId: address.threadId,
  };
  const read = async (selector: { threadOwnerId?: string | null } = {}) => {
    const threadTitleFor = { ...address, ...selector };
    return (await getSessionEntryAsync({ ...scope, threadTitleFor, readConsistency: "latest" }))
      ?.topicName;
  };
  const visit = async (threadOwnerId: string, accountId = address.accountId) => {
    const turn = { ...ctx, AccountId: accountId, ConversationRouteThreadOwnerId: threadOwnerId };
    await recordInboundSessionMeta({ ...scope, ctx: turn });
    await updateSessionLastRouteInScope(scope, {
      channel: address.channel,
      accountId,
      to: ctx.To,
      threadId: address.threadId,
      threadOwnerId,
      ctx: turn,
    });
  };
  const rename = (owner: string, name: string) =>
    recordInboundSessionMeta(
      {
        ...scope,
        createIfMissing: false,
        ctx: {
          ...ctx,
          ConversationRouteThreadOwnerId: owner,
          ThreadLabel: name,
          ThreadLabelSource: "explicit",
        },
      },
      { keepDeliveryRoute: true },
    );
  return { scope, read, visit, rename };
}

it("private SDK title: distinguishes a deliberate address from a missing or competing owner", async () => {
  const { visit, rename, read } = fixture();
  await visit(bot);
  await rename(bot, "Budget");
  expect(await read()).toBe("Budget");
  for (const threadOwnerId of [undefined, null, replacement, endpoint]) {
    expect(await read({ threadOwnerId })).toBeUndefined();
  }
  await visit(replacement);
  expect(await read()).toBeUndefined();
  await rename(replacement, "Travel");
  expect(await read()).toBeUndefined();
  expect(await read({ threadOwnerId: replacement })).toBe("Travel");
  await visit(bot);
  expect(await read()).toBeUndefined();
  expect(await read({ threadOwnerId: bot })).toBe("Budget");
});

it("private SDK title: rejects a legacy archive rename when the registry still records an owner", async () => {
  const { scope, visit, read, rename } = fixture();
  await visit(bot);
  await visit("222222", "work");
  const entry = loadSessionEntry(scope);
  const route = directThreadTitleRef(address);
  if (!entry || !route) {
    throw new Error("Missing prior private topic");
  }
  await replaceSessionEntry(scope, {
    ...entry,
    otherThreadTitles: { [route]: { topicName: "Legacy", topicNameSource: "explicit" } },
  });
  const before = loadSessionEntry(scope);
  await rename(endpoint, "Foreign");
  expect(await read()).toBeUndefined();
  expect(await read({ threadOwnerId: endpoint })).toBeUndefined();
  expect(loadSessionEntry(scope)?.otherThreadTitles).toEqual(before?.otherThreadTitles);
  expect(loadSessionEntry(scope)?.delivery).toEqual(before?.delivery);
});

it("private SDK title: keeps blank edit targets closed for missing or conflicting owners", async () => {
  const { scope, visit } = fixture();
  await visit(bot);
  await visit(replacement);
  const before = loadSessionEntry(scope);
  const other = { ...address, accountId: "unseen" };
  for (const threadTitleFor of [
    address,
    { ...other, threadOwnerId: undefined },
    { ...other, threadOwnerId: null },
  ]) {
    const view = await getSessionEntryAsync({
      ...scope,
      threadTitleFor,
      readConsistency: "latest",
    });
    expect(view?.topicNameSnapshot?.requestedRoute).toBeNull();
    expect(view).not.toHaveProperty("topicName");
    const delivery = normalizeSessionDeliveryState({
      context: {
        channel: address.channel,
        accountId: threadTitleFor.accountId,
        to: "telegram:42001",
        threadId: address.threadId,
      },
    });
    await expect(
      applySessionEntryPatch({ ...scope, patch: { ...view, delivery, topicName: "Forecast" } }),
    ).rejects.toThrow("Select the requested topic");
  }
  expect(loadSessionEntry(scope)).toEqual(before);
});
