import { expect, it } from "vitest";
import {
  createSessionRosterEventPacing,
  type SessionRosterRefresh,
} from "./session-roster-event-pacing.js";

it("flushes the latest pending row for each session on close", async () => {
  const roster = createSessionRosterEventPacing();
  const sent: unknown[] = [];
  const refresh: SessionRosterRefresh = async (takeLatest) => {
    sent.push(takeLatest()?.payload.messageId);
  };
  const offer = (session: string, messageId: string) =>
    roster.offer(session, "running", { event: "session.message", payload: { messageId } }, refresh);

  expect(offer("first", "one")).toBe(false);
  expect(offer("second", "two")).toBe(false);
  expect(offer("first", "three")).toBe(true);
  expect(offer("second", "four")).toBe(true);
  expect(offer("first", "five")).toBe(true);

  await roster.close();
  expect(sent).toEqual(["five", "four"]);
  expect(offer("first", "six")).toBe(false);
});

it("retires an in-flight shutdown row when a newer update publishes immediately", async () => {
  const roster = createSessionRosterEventPacing();
  const prepared = Promise.withResolvers<void>();
  const sent: unknown[] = [];
  const refresh: SessionRosterRefresh = async (takeLatest) => {
    await prepared.promise;
    const latest = takeLatest();
    if (latest) {
      sent.push(latest.payload.messageId);
    }
  };
  const offer = (messageId: string) =>
    roster.offer(
      "session",
      "running",
      { event: "session.message", payload: { messageId } },
      refresh,
    );

  expect(offer("first")).toBe(false);
  expect(offer("pending")).toBe(true);
  const closed = roster.close();
  expect(offer("newest")).toBe(false);
  prepared.resolve();
  await closed;

  expect(sent).toEqual([]);
});
