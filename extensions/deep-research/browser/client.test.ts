import type { ControlUiHost, ControlUiRecoveryStorageV1 } from "openclaw/plugin-sdk/control-ui";
import { expect, it, vi } from "vitest";
import { createResearchClient, type Scope } from "./client.js";

it("keeps a pending start and loads again after a reconnect retires its recovery handle", async () => {
  let connectionGeneration = 1;
  const saved = new Map<string, string>();
  const handle = (): ControlUiRecoveryStorageV1 => {
    const issued = connectionGeneration;
    const assertCurrent = () => {
      if (connectionGeneration !== issued) {
        throw new Error("The plugin recovery account has changed. Reopen this view.");
      }
    };
    return {
      version: 1,
      assertCurrent,
      getItem: (key) => {
        assertCurrent();
        return saved.get(key) ?? null;
      },
      setItem: (key, value) => {
        assertCurrent();
        saved.set(key, value);
      },
      removeItem: (key) => {
        assertCurrent();
        saved.delete(key);
      },
    };
  };
  const connection = { connected: true, canRead: true, canWrite: true };
  let jobs = [{ jobId: "before", state: "done" }];
  const request = vi.fn(async (method: string) => {
    if (method.endsWith(".list")) {
      return { jobs, sessionId: "session", incarnation: "one" };
    }
    if (method.endsWith(".read")) {
      return { sessionId: "session", incarnation: "one", job: { jobId: jobs[0]!.jobId } };
    }
    throw new Error("socket closed");
  });
  const listeners = new Set<() => void>();
  const host = {
    connection,
    request,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onEvent: () => () => {},
    get recoveryStorage() {
      return connection.connected ? handle() : null;
    },
  } as unknown as ControlUiHost;
  const notify = () => listeners.forEach((listener) => listener());
  const client = createResearchClient(
    host,
    { agentId: "main", sessionKey: "agent:main:harbour" } as Scope,
    new AbortController().signal,
    () => undefined,
    () => {},
  );
  await client.refresh();
  await client.mutate("start", "Survey the harbour");
  expect(client.pending()?.question).toBe("Survey the harbour");

  connection.connected = false;
  notify();
  connectionGeneration += 1;
  jobs = [{ jobId: "after", state: "running" }];
  connection.connected = true;
  notify();

  await vi.waitFor(() => expect(client.read().jobs.map((job) => job.jobId)).toEqual(["after"]));
  expect(client.read().offline).toBe(false);
  expect(client.pending()?.question).toBe("Survey the harbour");
});
