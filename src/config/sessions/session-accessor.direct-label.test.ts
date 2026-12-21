import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { MsgContext } from "../../auto-reply/templating.js";
import { resolveGatewaySessionDisplayName } from "../../gateway/session-utils-display.js";
import { closeOpenClawAgentDatabasesAsync } from "../../state/openclaw-agent-db.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { sessionDeliveryOrigin } from "../../utils/delivery-context.read.js";
import {
  loadSessionEntry,
  recordInboundSessionMeta,
  replaceSessionEntry,
} from "./session-accessor.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(async () => {
  await closeOpenClawAgentDatabasesAsync();
  await closeStateDatabaseForTest();
});

async function sharedSession() {
  const sessionKey = "agent:main:main";
  const storePath = path.join(tempDirs.make("openclaw-direct-label-"), "sessions.json");
  const scope = { storePath, sessionKey };
  await replaceSessionEntry(scope, { sessionId: "direct-label", updatedAt: 123 });
  return async (ctx: MsgContext) => {
    await recordInboundSessionMeta({
      ...scope,
      ctx: {
        ChatType: "direct",
        AccountId: "default",
        Surface: ctx.Provider,
        To: ctx.From,
        ...ctx,
      },
    });
    const entry = loadSessionEntry(scope);
    expect(entry).toBeDefined();
    return {
      label: sessionDeliveryOrigin(entry)?.label,
      display: resolveGatewaySessionDisplayName(sessionKey, entry),
    };
  };
}

const phone = "+15550001111";
const whatsapp = { Provider: "whatsapp", From: phone };

it.each([
  { ...whatsapp, name: "Alice", fallback: phone },
  { Provider: "imessage", From: `imessage:${phone}`, name: "Alice", fallback: phone },
  {
    Provider: "imessage",
    From: "imessage:alice@example.org",
    name: "Alice",
    fallback: "alice@example.org",
  },
  { Provider: "signal", From: `signal:${phone}`, name: `Alice id:${phone}`, fallback: phone },
])(
  "retains the last name for $From when only the address arrives",
  async ({ name, fallback, ...route }) => {
    const turn = await sharedSession();
    const named = await turn({ ...route, ConversationLabel: name });
    expect(named).toEqual({ label: name, display: name });
    expect(await turn({ ...route, ConversationLabel: fallback })).toEqual(named);
    const renamed = name.replace("Alice", "Alicia");
    expect(await turn({ ...route, ConversationLabel: renamed })).toEqual({
      label: renamed,
      display: renamed,
    });
  },
);

it.each([
  { change: "peer", next: { ...whatsapp, From: "+15550002222" } },
  { change: "account", next: { ...whatsapp, AccountId: "second" } },
  { change: "provider", next: { Provider: "signal", From: `signal:${phone}` } },
])("drops the previous name when the $change changes in a shared session", async ({ next }) => {
  const turn = await sharedSession();
  expect(await turn({ ...whatsapp, ConversationLabel: "Alice" })).toMatchObject({
    display: "Alice",
  });
  expect(await turn({ ...next, ConversationLabel: next.From })).toEqual({
    label: next.From,
    display: undefined,
  });
});

it("keeps a private Telegram topic title ahead of the sender label", async () => {
  const turn = await sharedSession();
  const route = { Provider: "telegram", From: "telegram:42", MessageThreadId: 77 };
  await turn({ ...route, ThreadLabel: "Travel", ConversationLabel: "Alice id:42" });
  expect(await turn({ ...route, ConversationLabel: "id:42" })).toEqual({
    label: "id:42",
    display: "Travel",
  });
});

it("assigns a stable generation when inbound metadata creates a group session", async () => {
  const storePath = path.join(tempDirs.make("openclaw-inbound-generation-"), "sessions.json");
  const record = async (id: string) => {
    const sessionKey = "agent:main:signal:group:" + id;
    await recordInboundSessionMeta({
      storePath,
      sessionKey,
      ctx: { ChatType: "group", Provider: "signal", From: "signal:group:" + id, GroupSubject: id },
    });
    return (await loadSessionEntry({ storePath, sessionKey }))?.lifecycleRevision;
  };
  const first = await record("alpha");
  expect(first).toBeTruthy();
  expect(await record("alpha")).toBe(first);
  expect(await record("beta")).not.toBe(first);
});
