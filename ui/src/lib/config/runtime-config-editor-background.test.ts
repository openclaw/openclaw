// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import {
  createConfigServerMock,
  createGatewayHarness,
  type createConfigCapabilityHarness,
} from "./config-test-harness.ts";
import { makeSnapshot } from "./config-write.test-support.ts";
import { createRuntimeConfigCapability } from "./runtime-config-capability.ts";

function createHarness(
  request: Parameters<typeof createConfigCapabilityHarness>[0] = createConfigServerMock().request,
) {
  const auth = { role: "operator", scopes: ["operator.read"] };
  const client = { request, auth } as unknown as GatewayBrowserClient;
  const { gateway, publish } = createGatewayHarness(client);
  const tasks: Array<() => Promise<void>> = [];
  const scheduleBackground = vi.fn(
    (task: () => Promise<void>) =>
      new Promise<void>((resolve, reject) => {
        tasks.push(() => task().then(resolve, reject));
      }),
  );
  const runtimeConfig = createRuntimeConfigCapability(gateway, {
    current: () => null,
    subscribe: () => () => undefined,
    scheduleBackground,
  });
  return { auth, client, publish, request, runtimeConfig, scheduleBackground, tasks };
}

describe("activated config editor automatic reads", () => {
  it.each(["reconnect", "plugin change"] as const)(
    "defers a %s refresh until scheduled",
    async (event) => {
      const h = createHarness();
      try {
        await h.runtimeConfig.ensureLoaded();
        expect(h.request).toHaveBeenCalledTimes(1);
        if (event === "reconnect") {
          h.publish(false);
          h.publish(true);
        } else {
          h.publish(true, h.client, undefined, { generation: 1 });
        }
        expect(h.tasks).toHaveLength(1);
        expect(h.request).toHaveBeenCalledTimes(1);
        await h.tasks[0]!();
        expect(h.request).toHaveBeenCalledTimes(2);
      } finally {
        h.runtimeConfig.dispose();
      }
    },
  );

  it("lets an explicit refresh run before deferred reconnect work without a duplicate", async () => {
    const h = createHarness();
    try {
      await h.runtimeConfig.ensureLoaded();
      h.publish(false);
      h.publish(true);
      expect(h.tasks).toHaveLength(1);
      await h.runtimeConfig.refresh();
      expect(h.request).toHaveBeenCalledTimes(2);
      await h.tasks[0]!();
      expect(h.request).toHaveBeenCalledTimes(2);
    } finally {
      h.runtimeConfig.dispose();
    }
  });

  it.each(["before release", "during release"] as const)(
    "retries a failed explicit read when reconnect work starts %s",
    async (timing) => {
      const response = createDeferred<ReturnType<typeof makeSnapshot>>();
      const request = vi.fn(async () => makeSnapshot({ hash: "hash-2" }));
      request.mockResolvedValueOnce(makeSnapshot({ hash: "hash-1" }));
      const h = createHarness(request);
      try {
        await h.runtimeConfig.ensureLoaded();
        h.publish(false);
        h.publish(true);
        request.mockImplementationOnce(() => response.promise);
        const explicit = h.runtimeConfig.refresh();
        const background = timing === "during release" ? h.tasks[0]!() : undefined;
        expect(request).toHaveBeenCalledTimes(2);
        response.reject(new Error("temporarily unavailable"));
        await explicit;
        await (background ?? h.tasks[0]!());
        expect(request).toHaveBeenCalledTimes(3);
        expect(h.runtimeConfig.state.configSnapshot?.hash).toBe("hash-2");
      } finally {
        response.resolve(makeSnapshot());
        h.runtimeConfig.dispose();
      }
    },
  );

  it.each(["disconnect", "access loss"] as const)(
    "does not retry a failed explicit read after %s",
    async (change) => {
      const response = createDeferred<ReturnType<typeof makeSnapshot>>();
      const request = vi.fn(async () => makeSnapshot());
      const h = createHarness(request);
      try {
        await h.runtimeConfig.ensureLoaded();
        h.publish(false);
        h.publish(true);
        request.mockImplementationOnce(() => response.promise);
        const explicit = h.runtimeConfig.refresh();
        const background = h.tasks[0]!();
        if (change === "disconnect") {
          h.publish(false);
        } else {
          h.auth.scopes = ["operator.sessions.read"];
        }
        response.reject(new Error("temporarily unavailable"));
        await Promise.all([explicit, background]);
        expect(request).toHaveBeenCalledTimes(2);
      } finally {
        response.resolve(makeSnapshot());
        h.runtimeConfig.dispose();
      }
    },
  );

  it("does not retry a denied explicit read", async () => {
    const request = vi.fn(async () => makeSnapshot());
    const h = createHarness(request);
    try {
      await h.runtimeConfig.ensureLoaded();
      h.publish(false);
      h.publish(true);
      request.mockRejectedValueOnce(
        new GatewayRequestError({ code: "FORBIDDEN", message: "access denied" }),
      );
      await h.runtimeConfig.refresh();
      await h.tasks[0]!();
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      h.runtimeConfig.dispose();
    }
  });

  it("coalesces plugin changes with a queued reconnect read", async () => {
    const h = createHarness();
    try {
      await h.runtimeConfig.ensureLoaded();
      h.publish(false);
      h.publish(true);
      h.publish(true, h.client, undefined, { generation: 1 });
      h.publish(true, h.client, undefined, { generation: 2 });
      expect(h.tasks).toHaveLength(1);
      await h.tasks[0]!();
      expect(h.request).toHaveBeenCalledTimes(2);
    } finally {
      h.runtimeConfig.dispose();
    }
  });

  it("joins an already-started explicit read without waiting on itself", async () => {
    const response = createDeferred<ReturnType<typeof makeSnapshot>>();
    const request = vi.fn(async () => makeSnapshot());
    const h = createHarness(request);
    try {
      await h.runtimeConfig.ensureLoaded();
      h.publish(false);
      h.publish(true);
      request.mockImplementationOnce(() => response.promise);
      const foreground = h.runtimeConfig.refresh();
      const background = h.tasks[0]!();
      expect(request).toHaveBeenCalledTimes(2);
      response.resolve(makeSnapshot());
      await Promise.all([foreground, background]);
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      response.resolve(makeSnapshot());
      h.runtimeConfig.dispose();
    }
  });

  it("drops an obsolete reconnect and rechecks access before dispatch", async () => {
    const h = createHarness();
    try {
      await h.runtimeConfig.ensureLoaded();
      h.publish(false);
      h.publish(true);
      h.publish(false);
      h.publish(true);
      expect(h.tasks).toHaveLength(2);
      await h.tasks[0]!();
      expect(h.request).toHaveBeenCalledTimes(1);
      h.auth.scopes = ["operator.sessions.read"];
      await h.tasks[1]!();
      expect(h.request).toHaveBeenCalledTimes(1);
    } finally {
      h.runtimeConfig.dispose();
    }
  });

  it("preserves a dirty draft and resumes its autosave after reconnect refresh", async () => {
    vi.useFakeTimers();
    const server = createConfigServerMock();
    const h = createHarness(server.request);
    try {
      await h.runtimeConfig.ensureLoaded();
      h.runtimeConfig.patchForm(["count"], 2);
      h.publish(false);
      h.publish(true);
      expect(h.tasks).toHaveLength(1);
      expect(h.runtimeConfig.state.configForm).toEqual({ count: 2 });
      expect(server.submissions).toHaveLength(0);
      await h.tasks[0]!();
      await vi.advanceTimersByTimeAsync(800);
      expect(server.submissions).toHaveLength(1);
      expect(JSON.parse(server.submissions[0]!.raw)).toEqual({ count: 2 });
    } finally {
      h.runtimeConfig.setWritesSuspended(true);
      h.runtimeConfig.dispose();
    }
  });

  it("resumes a dirty draft when an explicit refresh beats the queued reconnect read", async () => {
    vi.useFakeTimers();
    const server = createConfigServerMock();
    const h = createHarness(server.request);
    try {
      await h.runtimeConfig.ensureLoaded();
      h.runtimeConfig.patchForm(["count"], 2);
      h.publish(false);
      h.publish(true);
      await h.runtimeConfig.refresh();
      expect(server.request).toHaveBeenCalledTimes(2);
      await h.tasks[0]!();
      await vi.advanceTimersByTimeAsync(800);
      expect(server.submissions).toHaveLength(1);
      expect(JSON.parse(server.submissions[0]!.raw)).toEqual({ count: 2 });
    } finally {
      h.runtimeConfig.setWritesSuspended(true);
      h.runtimeConfig.dispose();
    }
  });

  it("resumes a dirty draft after a failed explicit refresh and queued recovery", async () => {
    vi.useFakeTimers();
    const server = createConfigServerMock();
    const h = createHarness(server.request);
    try {
      await h.runtimeConfig.ensureLoaded();
      h.runtimeConfig.patchForm(["count"], 2);
      h.publish(false);
      h.publish(true);
      server.request.mockRejectedValueOnce(new Error("temporarily unavailable"));
      await h.runtimeConfig.refresh();
      expect(server.submissions).toHaveLength(0);
      await h.tasks[0]!();
      await vi.advanceTimersByTimeAsync(800);
      expect(server.submissions).toHaveLength(1);
      expect(JSON.parse(server.submissions[0]!.raw)).toEqual({ count: 2 });
    } finally {
      h.runtimeConfig.setWritesSuspended(true);
      h.runtimeConfig.dispose();
    }
  });

  it("does not delay an explicit save or repeat the read after its acknowledgement", async () => {
    const server = createConfigServerMock();
    const h = createHarness(server.request);
    try {
      await h.runtimeConfig.ensureLoaded();
      h.runtimeConfig.patchForm(["count"], 2);
      h.publish(false);
      h.publish(true);
      await expect(h.runtimeConfig.save()).resolves.toBe(true);
      expect(server.submissions).toHaveLength(1);
      const readsAfterSave = server.request.mock.calls.filter(
        ([method]) => method === "config.get",
      ).length;
      await h.tasks[0]!();
      expect(server.request.mock.calls.filter(([method]) => method === "config.get")).toHaveLength(
        readsAfterSave,
      );
    } finally {
      h.runtimeConfig.setWritesSuspended(true);
      h.runtimeConfig.dispose();
    }
  });

  it("runs an inline scheduler without deadlocking", async () => {
    const request = vi.fn(async () => makeSnapshot());
    const client = { request } as unknown as GatewayBrowserClient;
    const { gateway, publish } = createGatewayHarness(client);
    const scheduleBackground = vi.fn((task: () => Promise<void>) => task());
    const runtimeConfig = createRuntimeConfigCapability(gateway, {
      current: () => null,
      subscribe: () => () => undefined,
      scheduleBackground,
    });
    try {
      await runtimeConfig.ensureLoaded();
      publish(false);
      publish(true);
      await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
      expect(scheduleBackground).toHaveBeenCalledOnce();
    } finally {
      runtimeConfig.dispose();
    }
  });

  it("reports scheduler failures and allows an immediate explicit retry", async () => {
    const request = vi.fn(async () => makeSnapshot());
    const client = { request } as unknown as GatewayBrowserClient;
    const { gateway, publish } = createGatewayHarness(client);
    const runtimeConfig = createRuntimeConfigCapability(gateway, {
      current: () => null,
      subscribe: () => () => undefined,
      scheduleBackground: async () => {
        throw new Error("scheduler failed");
      },
    });
    try {
      await runtimeConfig.ensureLoaded();
      publish(false);
      publish(true);
      await vi.waitFor(() => expect(runtimeConfig.state.lastError).toContain("scheduler failed"));
      expect(request).toHaveBeenCalledTimes(1);
      await runtimeConfig.refresh();
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      runtimeConfig.dispose();
    }
  });

  it("does not schedule interrupted-write recovery", async () => {
    const ack = createDeferred<unknown>();
    const request = vi.fn(async (method: string) => {
      if (method === "config.get") {
        return makeSnapshot();
      }
      if (method === "config.set") {
        return ack.promise;
      }
      return {};
    });
    const h = createHarness(request);
    try {
      await h.runtimeConfig.ensureLoaded();
      h.runtimeConfig.patchForm(["count"], 2);
      const save = h.runtimeConfig.save();
      await vi.waitFor(() => expect(request).toHaveBeenCalledWith("config.set", expect.anything()));
      h.publish(false);
      h.publish(true);
      expect(request.mock.calls.filter(([method]) => method === "config.get")).toHaveLength(2);
      expect(h.tasks).toHaveLength(0);
      ack.resolve({ config: { count: 2 }, hash: "hash-2" });
      await save;
    } finally {
      ack.resolve({});
      h.runtimeConfig.setWritesSuspended(true);
      h.runtimeConfig.dispose();
    }
  });
});
