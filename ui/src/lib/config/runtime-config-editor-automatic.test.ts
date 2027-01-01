// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { createConnectionBootstrapCoordinator } from "../../app/connection-bootstrap.ts";
import { makeSnapshot } from "./config-write.test-support.ts";
import {
  createEditorHarness,
  foregroundHold,
  reconnectWithForegroundHold,
  reconnectConfig,
} from "./runtime-config-background.test-support.ts";

describe("activated editor with reconnect coordinator", () => {
  it.each([false, true])("holds reconnect reads and honors explicit demand: %s", async (demand) => {
    const coordinator = createConnectionBootstrapCoordinator();
    const scheduled: Promise<void>[] = [];
    const h = createEditorHarness({
      scheduleBackground: (task) => {
        const result = coordinator.run(task, task, { background: true });
        scheduled.push(result);
        return result;
      },
    });
    try {
      await h.runtimeConfig.ensureLoaded();
      await h.runtimeConfig.ensureSchemaLoaded();
      expect(h.count("config.get")).toBe(1);
      expect(h.count("config.schema")).toBe(1);
      const release = reconnectWithForegroundHold(coordinator, h);
      await Promise.resolve();
      expect(scheduled.length).toBeGreaterThanOrEqual(2);
      expect(h.count("config.get")).toBe(1);
      expect(h.count("config.schema")).toBe(1);
      if (demand) {
        await h.runtimeConfig.refresh();
        await h.runtimeConfig.refreshSchema();
        expect(h.count("config.get")).toBe(2);
        expect(h.count("config.schema")).toBe(2);
        expect(coordinator.foregroundReady).toBe(false);
      }
      release();
      let observed = -1;
      for (let attempt = 0; attempt < 10 && observed !== scheduled.length; attempt++) {
        observed = scheduled.length;
        await Promise.all(scheduled);
        await Promise.resolve();
      }
      expect(observed).toBe(scheduled.length);
      expect(coordinator.foregroundReady).toBe(true);
      expect(h.count("config.get")).toBe(2);
      expect(h.count("config.schema")).toBe(2);
    } finally {
      coordinator.reset();
      h.runtimeConfig.dispose();
    }
  });

  it("holds applied-config polling until the foreground reply releases", async () => {
    vi.useFakeTimers();
    const coordinator = createConnectionBootstrapCoordinator();
    const scheduled: Promise<void>[] = [];
    const h = createEditorHarness({
      needsApply: true,
      scheduleBackground: (task) => {
        const result = coordinator.run(task, task, { background: true });
        scheduled.push(result);
        return result;
      },
    });
    try {
      await h.runtimeConfig.ensureLoaded();
      h.request.mockResolvedValueOnce(
        makeSnapshot({ configRevisionHash: "hash-1", appliedConfigHash: "hash-1" }),
      );
      const release = foregroundHold(coordinator, h.client);
      await vi.advanceTimersByTimeAsync(250);
      expect(scheduled).toHaveLength(1);
      expect(h.count("config.get")).toBe(1);
      release();
      await Promise.all(scheduled);
      expect(h.count("config.get")).toBe(2);
      expect(h.runtimeConfig.state.configNeedsApply).toBe(false);
    } finally {
      coordinator.reset();
      h.runtimeConfig.dispose();
    }
  });
});

describe("activated editor background polling and schema refresh", () => {
  it("schedules applied-config polling instead of dispatching during foreground work", async () => {
    vi.useFakeTimers();
    const h = createEditorHarness({ needsApply: true });
    try {
      await h.runtimeConfig.ensureLoaded();
      expect(h.count("config.get")).toBe(1);
      await vi.advanceTimersByTimeAsync(250);
      expect(h.tasks).toHaveLength(1);
      expect(h.count("config.get")).toBe(1);
      await h.tasks[0]!();
      expect(h.count("config.get")).toBe(2);
    } finally {
      h.runtimeConfig.dispose();
    }
  });

  it("applies the polling result after scheduled dispatch", async () => {
    vi.useFakeTimers();
    const h = createEditorHarness({ needsApply: true });
    try {
      await h.runtimeConfig.ensureLoaded();
      h.request.mockResolvedValueOnce(
        makeSnapshot({ configRevisionHash: "hash-1", appliedConfigHash: "hash-1" }),
      );
      await vi.advanceTimersByTimeAsync(250);
      await h.tasks[0]!();
      expect(h.runtimeConfig.state.configNeedsApply).toBe(false);
    } finally {
      h.runtimeConfig.dispose();
    }
  });

  it("lets an explicit config refresh supersede queued polling", async () => {
    vi.useFakeTimers();
    const h = createEditorHarness({ needsApply: true });
    try {
      await h.runtimeConfig.ensureLoaded();
      await vi.advanceTimersByTimeAsync(250);
      await h.runtimeConfig.refresh();
      expect(h.count("config.get")).toBe(2);
      await h.tasks[0]!();
      expect(h.count("config.get")).toBe(2);
    } finally {
      h.runtimeConfig.dispose();
    }
  });

  it("schedules automatic schema re-admission on reconnect", async () => {
    const h = createEditorHarness();
    try {
      await h.runtimeConfig.ensureLoaded();
      await h.runtimeConfig.ensureSchemaLoaded();
      expect(h.count("config.schema")).toBe(1);
      reconnectConfig(h);
      expect(h.count("config.schema")).toBe(1);
      expect(h.count("config.get")).toBe(1);
      expect(h.tasks).toHaveLength(2);
      await h.tasks[0]!();
      await h.tasks[1]!();
      expect(h.count("config.get")).toBe(2);
      expect(h.count("config.schema")).toBe(2);
    } finally {
      h.runtimeConfig.dispose();
    }
  });

  it("schedules the schema follow-up after an automatic plugin config refresh", async () => {
    const h = createEditorHarness();
    try {
      await h.runtimeConfig.ensureLoaded();
      await h.runtimeConfig.ensureSchemaLoaded();
      h.publish(true, h.client, undefined, { generation: 1 });
      expect(h.tasks).toHaveLength(1);
      await h.tasks[0]!();
      expect(h.count("config.schema")).toBe(1);
      await vi.waitFor(() => expect(h.tasks).toHaveLength(2));
      await h.tasks[1]!();
      expect(h.count("config.schema")).toBe(2);
    } finally {
      h.runtimeConfig.dispose();
    }
  });

  it("does not make explicit schema refresh wait for a queued automatic follow-up", async () => {
    const h = createEditorHarness();
    try {
      await h.runtimeConfig.ensureLoaded();
      await h.runtimeConfig.ensureSchemaLoaded();
      h.publish(true, h.client, undefined, { generation: 1 });
      await h.tasks[0]!();
      await vi.waitFor(() => expect(h.tasks).toHaveLength(2));
      await h.runtimeConfig.refreshSchema();
      expect(h.count("config.schema")).toBe(2);
      await h.tasks[1]!();
      expect(h.count("config.schema")).toBe(2);
    } finally {
      h.runtimeConfig.dispose();
    }
  });

  it("admits a schema explicitly requested offline without waiting for background work", async () => {
    const h = createEditorHarness();
    try {
      await h.runtimeConfig.ensureLoaded();
      h.publish(false);
      await h.runtimeConfig.ensureSchemaLoaded();
      h.publish(true);
      expect(h.count("config.schema")).toBe(1);
      expect(h.count("config.get")).toBe(1);
    } finally {
      h.runtimeConfig.dispose();
    }
  });

  it("preserves an explicit offline schema demand after an earlier admitted schema", async () => {
    const h = createEditorHarness();
    try {
      await h.runtimeConfig.ensureLoaded();
      await h.runtimeConfig.ensureSchemaLoaded();
      h.publish(false);
      await h.runtimeConfig.ensureSchemaLoaded();
      h.publish(true);
      expect(h.count("config.schema")).toBe(2);
      expect(h.count("config.get")).toBe(1);
    } finally {
      h.runtimeConfig.dispose();
    }
  });

  it.each(["access", "reconnect", "dispose"] as const)(
    "does not dispatch an obsolete schema follow-up after %s",
    async (retirement) => {
      const h = createEditorHarness();
      try {
        await h.runtimeConfig.ensureLoaded();
        await h.runtimeConfig.ensureSchemaLoaded();
        h.publish(true, h.client, undefined, { generation: 1 });
        await h.tasks[0]!();
        await vi.waitFor(() => expect(h.tasks).toHaveLength(2));
        if (retirement === "access") {
          h.auth.scopes = ["operator.sessions.read"];
        } else if (retirement === "reconnect") {
          reconnectConfig(h);
        } else {
          h.runtimeConfig.dispose();
        }
        await h.tasks[1]!();
        expect(h.count("config.schema")).toBe(1);
      } finally {
        h.runtimeConfig.dispose();
      }
    },
  );

  it("does not deadlock a serial coordinator when config schedules schema", async () => {
    const gate = createDeferred();
    let tail = gate.promise;
    const h = createEditorHarness({
      scheduleBackground: (task) => {
        const scheduled = tail.then(task);
        tail = scheduled;
        return scheduled;
      },
    });
    try {
      await h.runtimeConfig.ensureLoaded();
      await h.runtimeConfig.ensureSchemaLoaded();
      h.publish(true, h.client, undefined, { generation: 1 });
      expect(h.count("config.get")).toBe(1);
      expect(h.count("config.schema")).toBe(1);
      gate.resolve();
      await vi.waitFor(() => expect(h.count("config.schema")).toBe(2));
      expect(h.count("config.get")).toBe(2);
    } finally {
      gate.resolve();
      h.runtimeConfig.dispose();
    }
  });

  it("reports a schema scheduling failure and permits an explicit retry", async () => {
    let calls = 0;
    const h = createEditorHarness({
      scheduleBackground: () => {
        calls += 1;
        if (calls === 1) {
          return new Promise<void>(() => {});
        }
        throw new Error("background admission failed");
      },
    });
    try {
      await h.runtimeConfig.ensureLoaded();
      await h.runtimeConfig.ensureSchemaLoaded();
      reconnectConfig(h);
      await vi.waitFor(() =>
        expect(h.runtimeConfig.state.lastError).toContain("background admission failed"),
      );
      expect(calls).toBe(2);
      expect(h.count("config.schema")).toBe(1);
      await h.runtimeConfig.refreshSchema();
      expect(h.count("config.schema")).toBe(2);
      expect(calls).toBe(2);
    } finally {
      h.runtimeConfig.dispose();
    }
  });

  it("does not defer interrupted-write recovery config reads", async () => {
    const h = createEditorHarness();
    const ack = createDeferred<unknown>();
    h.request.mockImplementation(async (method) => {
      if (method === "config.set") {
        return ack.promise;
      }
      if (method === "config.schema") {
        return { schema: {}, uiHints: {}, version: "schema-1" };
      }
      return makeSnapshot({ raw: '{"count":1}' });
    });
    try {
      await h.runtimeConfig.ensureLoaded();
      await h.runtimeConfig.ensureSchemaLoaded();
      h.runtimeConfig.patchForm(["count"], 2);
      const save = h.runtimeConfig.save();
      await vi.waitFor(() => expect(h.count("config.set")).toBe(1));
      reconnectConfig(h);
      expect(h.count("config.get")).toBe(2);
      expect(h.count("config.schema")).toBe(1);
      ack.resolve({ config: { count: 2 }, hash: "hash-2" });
      await save;
    } finally {
      ack.resolve({});
      h.runtimeConfig.setWritesSuspended(true);
      h.runtimeConfig.dispose();
    }
  });
});
