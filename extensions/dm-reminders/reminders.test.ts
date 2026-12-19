import { expect, it } from "vitest";
import { handleCommand, matchRoute, routeAdmitted, routeKey } from "./reminders.js";
import { createScheduler, type Bucket } from "./scheduler.js";

const route = {
  channel: "whatsapp",
  accountId: "default",
  agentId: "helper",
  senderId: "+12025550102",
  timeZone: "America/Los_Angeles",
};
const ctx = {
  channelId: route.channel,
  accountId: route.accountId,
  senderId: route.senderId,
  sessionKey: "agent:helper:whatsapp:direct:" + route.senderId,
  messageId: "m1",
};
const event = { content: "Remind me in 10 minutes to stand up", isGroup: false };
const now = Date.UTC(2026, 11, 1);

function fixture(delivered = true) {
  let bucket: Bucket | undefined;
  let rev = 0;
  const sent: string[] = [];
  const store = {
    async observe(key: string) {
      expect(key).toBe(routeKey(route));
      return { value: bucket, comparison: String(rev) };
    },
    async compareAndApply(key: string, comparison: string, intent: { value: Bucket }) {
      expect(key).toBe(routeKey(route));
      if (comparison !== String(rev)) {
        return { status: "conflict" };
      }
      rev++;
      bucket = intent.value;
      return { status: "applied" };
    },
  };
  const create = () =>
    createScheduler([route], store, async (r, text) => {
      expect(r).toEqual(route);
      sent.push(text);
      return delivered;
    });
  const app = create();
  return {
    app,
    create,
    sent,
    items: () => bucket?.items,
    receive: (content: string, id: string) =>
      app.receive({ ...event, content }, { ...ctx, messageId: id }, now),
  };
}
it("requires the exact allowed peer in the bound agent DM", async () => {
  const { app, items } = fixture();
  for (const other of [
    { senderId: "+12025550103" },
    { channelId: "telegram" },
    { sessionKey: "agent:helper:main" },
    { sessionKey: "agent:helper:cron:job" },
    { sessionKey: ctx.sessionKey.replace("helper", "other") },
    { accountId: "other" },
    { messageId: undefined },
  ]) {
    expect(matchRoute([route], { ...ctx, ...other })).toBeUndefined();
  }
  expect(await app.receive({ ...event, isGroup: true }, ctx, now)).toBeUndefined();
  expect(items()).toBeUndefined();
});
it("rechecks a unique binding and current allowlist", () => {
  const config = {
    channels: { whatsapp: { dmPolicy: "allowlist", allowFrom: [route.senderId] } },
    bindings: [
      {
        agentId: route.agentId,
        match: { channel: route.channel, peer: { kind: "direct", id: route.senderId } },
      },
    ],
  };
  expect(routeAdmitted(config, route)).toBe(true);
  expect(routeAdmitted({ ...config, bindings: [] }, route)).toBe(false);
  expect(
    routeAdmitted({ ...config, bindings: [...config.bindings, ...config.bindings] }, route),
  ).toBe(false);
  expect(routeAdmitted(config, { ...route, agentId: "other" })).toBe(false);
  config.channels.whatsapp.allowFrom = [];
  expect(routeAdmitted(config, route)).toBe(false);
});
it("deduplicates inbound creates and concurrent service claims across reloads", async () => {
  const { app, create, items, sent } = fixture();
  await app.receive(event, ctx, now);
  await app.receive(event, ctx, now);
  expect(items()).toHaveLength(1);
  const restored = create();
  await restored.tick(route, now + 1);
  expect(sent).toHaveLength(0);
  await Promise.all([app.tick(route, now + 600000), restored.tick(route, now + 600000)]);
  expect(sent).toEqual(["Reminder: stand up"]);
  expect(items()).toEqual([]);
});
it("edits, coalesces missed repeats and cancels", async () => {
  const { app, receive, items, sent } = fixture();
  await receive("remind me every hour to rest", "1");
  const id = items()?.[0]?.id;
  await receive("change reminder " + id + " every 30 minutes to walk", "2");
  await app.tick(route, now + 3600000);
  expect(sent).toEqual(["Reminder: walk"]);
  expect(items()?.[0]?.due).toBe(now + 5400000);
  await receive("cancel reminder " + id, "3");
  expect(items()).toEqual([]);
});
it("keeps uncertain sends visible without retrying", async () => {
  const { app, receive, sent } = fixture(false);
  await receive(event.content, "1");
  await app.tick(route, now + 600000);
  await app.tick(route, now + 660000);
  expect(sent).toHaveLength(1);
  expect((await receive("my reminders", "2"))?.text).toMatch(/unconfirmed/);
});
it("does not accept media, control directives, past dates or rapid repeats", () => {
  for (const body of [
    "remind me every 1 minute to repeat",
    "remind me in 5 minutes to MEDIA:/tmp/test",
    "remind me in 5 minutes to [[audio_as_voice]]",
    "remind me at 2001-01-01T12:00Z to travel",
    "remind me in 5 minutes to " + "x".repeat(241),
  ]) {
    expect(handleCommand(body, route, "m6", [], now)?.next).toBeUndefined();
  }
});
