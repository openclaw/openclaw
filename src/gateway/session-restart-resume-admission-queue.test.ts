import { expect, it } from "vitest";
import { createRestartAdmissionQueue } from "./session-restart-resume-admission-queue.js";

it("preserves FIFO while giving every fourth admission to the oldest waiting session", async () => {
  const queue = createRestartAdmissionQueue(1);
  const signal = new AbortController().signal;
  const order: string[] = [];
  let freshSend = false;
  const release = await queue.acquire(signal, () => false);
  const enqueue = (name: string, human: () => boolean) =>
    queue.acquire(signal, human).then((complete) => {
      order.push(name);
      complete();
    });
  const waiting = [
    enqueue("oldest", () => false),
    enqueue("human-1", () => true),
    enqueue("fresh-send", () => freshSend),
    enqueue("human-2", () => true),
    enqueue("human-3", () => true),
    enqueue("human-4", () => true),
    enqueue("background", () => false),
  ];
  freshSend = true;
  release();
  await Promise.all(waiting);
  expect(order).toEqual([
    "human-1",
    "fresh-send",
    "oldest",
    "human-2",
    "human-3",
    "human-4",
    "background",
  ]);
});

it("uses the FIFO turn for a session even with earlier custody work waiting", async () => {
  const queue = createRestartAdmissionQueue(1);
  const signal = new AbortController().signal;
  const order: string[] = [];
  for (let index = 0; index < 2; index++) {
    (await queue.acquire(signal, () => false))();
  }
  const release = await queue.acquire(signal, () => false);
  const enqueue = (name: string, human: boolean, kind: "session" | "custody") =>
    queue
      .acquire(signal, () => human, kind)
      .then((complete) => {
        order.push(name);
        complete();
      });
  const waiting = [
    enqueue("custody", false, "custody"),
    enqueue("oldest-session", false, "session"),
    enqueue("fresh-send", true, "session"),
  ];
  release();
  await Promise.all(waiting);
  expect(order).toEqual(["oldest-session", "fresh-send", "custody"]);
});
