// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { createGatewayHarness } from "./config-test-harness.ts";
import { makeSnapshot } from "./config-write.test-support.ts";
import { createRuntimeConfigCapability } from "./runtime-config-capability.ts";

function createHarness() {
  const request = vi.fn(async () => makeSnapshot());
  const auth = { role: "operator", scopes: ["operator.read"] };
  const client = { request, auth } as unknown as GatewayBrowserClient;
  const { gateway, publish } = createGatewayHarness(client);
  const tasks: Array<() => Promise<void>> = [];
  let config: Record<string, unknown> | null = null;
  const scheduleBackground = vi.fn(
    (task: () => Promise<void>) =>
      new Promise<void>((resolve, reject) => {
        tasks.push(() => task().then(resolve, reject));
      }),
  );
  const runtimeConfig = createRuntimeConfigCapability(gateway, {
    current: () => config,
    subscribe: () => () => undefined,
    scheduleBackground,
  });
  return {
    request,
    client,
    auth,
    publish,
    runtimeConfig,
    tasks,
    scheduleBackground,
    setBootstrap(value: Record<string, unknown> | null) {
      config = value;
    },
  };
}

describe("automatic runtime config display reads", () => {
  it("does not fetch when bootstrap becomes available before a reconnect fallback starts", async () => {
    const h = createHarness();
    try {
      h.publish(false);
      h.publish(true);
      expect(h.tasks).toHaveLength(1);
      expect(h.request).not.toHaveBeenCalled();
      h.setBootstrap({ identity: "ready" });
      await h.tasks[0]!();
      expect(h.request).not.toHaveBeenCalled();
    } finally {
      h.runtimeConfig.dispose();
    }
  });

  it("coalesces automatic fallback demands and fetches once if bootstrap is still missing", async () => {
    const h = createHarness();
    try {
      h.publish(false);
      h.publish(true);
      const first = h.runtimeConfig.ensureDisplayLoaded({ background: true });
      const second = h.runtimeConfig.ensureDisplayLoaded({ background: true });
      expect(h.tasks).toHaveLength(1);
      expect(h.request).not.toHaveBeenCalled();
      await h.tasks[0]!();
      await Promise.all([first, second]);
      expect(h.request).toHaveBeenCalledTimes(1);
      expect(h.runtimeConfig.state.configSnapshot?.hash).toBe("hash-1");
    } finally {
      h.runtimeConfig.dispose();
    }
  });

  it.each(["display", "editor"] as const)(
    "does not make an explicit %s read wait for deferred automatic work",
    async (kind) => {
      const h = createHarness();
      try {
        h.publish(false);
        h.publish(true);
        expect(h.tasks).toHaveLength(1);
        await (kind === "display"
          ? h.runtimeConfig.refreshDisplay()
          : h.runtimeConfig.ensureLoaded());
        expect(h.request).toHaveBeenCalledTimes(1);
        await h.tasks[0]!();
        expect(h.request).toHaveBeenCalledTimes(1);
      } finally {
        h.runtimeConfig.dispose();
      }
    },
  );

  it("does not dispatch an old task after the same client reconnects again", async () => {
    const h = createHarness();
    try {
      h.publish(false);
      h.publish(true);
      h.publish(false);
      h.publish(true);
      expect(h.tasks).toHaveLength(2);
      await h.tasks[0]!();
      expect(h.request).not.toHaveBeenCalled();
      await h.tasks[1]!();
      expect(h.request).toHaveBeenCalledTimes(1);
    } finally {
      h.runtimeConfig.dispose();
    }
  });

  it("does not dispatch a deferred fallback after read access is lost", async () => {
    const h = createHarness();
    try {
      h.publish(false);
      h.publish(true);
      expect(h.tasks).toHaveLength(1);
      h.auth.scopes = ["operator.sessions.read"];
      await h.tasks[0]!();
      expect(h.request).not.toHaveBeenCalled();
    } finally {
      h.runtimeConfig.dispose();
    }
  });

  it("joins an already-started foreground read rather than issuing a fallback", async () => {
    const h = createHarness();
    const response = createDeferred<ReturnType<typeof makeSnapshot>>();
    h.request.mockImplementationOnce(() => response.promise);
    try {
      h.publish(false);
      h.publish(true);
      const foreground = h.runtimeConfig.refreshDisplay();
      expect(h.request).toHaveBeenCalledTimes(1);
      await h.tasks[0]!();
      expect(h.request).toHaveBeenCalledTimes(1);
      response.resolve(makeSnapshot());
      await foreground;
      expect(h.runtimeConfig.state.configSnapshot?.hash).toBe("hash-1");
    } finally {
      h.runtimeConfig.dispose();
    }
  });

  it("preserves read failure and allows an immediate explicit retry", async () => {
    const h = createHarness();
    h.request.mockRejectedValueOnce(new Error("gateway unavailable"));
    try {
      h.publish(false);
      h.publish(true);
      await h.tasks[0]!();
      expect(h.runtimeConfig.state.configReadFailed).toBe(true);
      expect(h.runtimeConfig.state.lastError).toContain("gateway unavailable");
      await h.runtimeConfig.refreshDisplay();
      expect(h.request).toHaveBeenCalledTimes(2);
      expect(h.runtimeConfig.state.configSnapshot?.hash).toBe("hash-1");
    } finally {
      h.runtimeConfig.dispose();
    }
  });

  it("runs an inline scheduler without reentrant duplicate reads", async () => {
    const request = vi.fn(async () => makeSnapshot());
    const client = { request } as unknown as GatewayBrowserClient;
    const { gateway, publish } = createGatewayHarness(client);
    const scheduleBackground = vi.fn((task: () => Promise<void>) => task());
    const runtimeConfig = createRuntimeConfigCapability(gateway, {
      current: () => null,
      subscribe: () => () => undefined,
      scheduleBackground,
    });
    const stop = runtimeConfig.subscribe(() => {
      void runtimeConfig.ensureDisplayLoaded({ background: true });
    });
    try {
      publish(false);
      publish(true);
      await vi.waitFor(() => expect(runtimeConfig.state.configSnapshot?.hash).toBe("hash-1"));
      expect(scheduleBackground).toHaveBeenCalledTimes(1);
      expect(request).toHaveBeenCalledTimes(1);
    } finally {
      stop();
      runtimeConfig.dispose();
    }
  });

  it("defaults to immediate reads without a scheduler", async () => {
    const request = vi.fn(async () => makeSnapshot());
    const client = { request } as unknown as GatewayBrowserClient;
    const { gateway, publish } = createGatewayHarness(client);
    const runtimeConfig = createRuntimeConfigCapability(gateway);
    try {
      publish(false);
      publish(true);
      expect(request).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => expect(runtimeConfig.state.configSnapshot?.hash).toBe("hash-1"));
    } finally {
      runtimeConfig.dispose();
    }
  });

  it("propagates a scheduler failure to an automatic caller", async () => {
    const request = vi.fn(async () => makeSnapshot());
    const client = { request } as unknown as GatewayBrowserClient;
    const { gateway } = createGatewayHarness(client);
    const runtimeConfig = createRuntimeConfigCapability(gateway, {
      current: () => null,
      subscribe: () => () => undefined,
      scheduleBackground: async () => {
        throw new Error("scheduler failed");
      },
    });
    try {
      await expect(runtimeConfig.ensureDisplayLoaded({ background: true })).rejects.toThrow(
        "scheduler failed",
      );
      expect(request).not.toHaveBeenCalled();
      await runtimeConfig.refreshDisplay();
      expect(request).toHaveBeenCalledTimes(1);
    } finally {
      runtimeConfig.dispose();
    }
  });

  it("shows a scheduler failure from an automatic reconnect", async () => {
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
      publish(false);
      publish(true);
      await vi.waitFor(() => expect(runtimeConfig.state.lastError).toContain("scheduler failed"));
      expect(request).not.toHaveBeenCalled();
      await runtimeConfig.refreshDisplay();
      expect(request).toHaveBeenCalledOnce();
    } finally {
      runtimeConfig.dispose();
    }
  });

  it("retains the ensure retry cooldown when a deferred fallback fails", async () => {
    const request = vi.fn(async () => {
      throw new Error("gateway unavailable");
    });
    const client = { request } as unknown as GatewayBrowserClient;
    const { gateway } = createGatewayHarness(client);
    const runtimeConfig = createRuntimeConfigCapability(gateway, {
      current: () => null,
      subscribe: () => () => undefined,
      scheduleBackground: (task) => task(),
    });
    let publications = 0;
    const stop = runtimeConfig.subscribe(() => {
      if (publications++ < 50) {
        queueMicrotask(() => void runtimeConfig.ensureDisplayLoaded({ background: true }));
      }
    });
    try {
      await runtimeConfig.ensureDisplayLoaded({ background: true });
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
      expect(request).toHaveBeenCalledOnce();
    } finally {
      stop();
      runtimeConfig.dispose();
    }
  });

  it("retains a forced config change refresh even when bootstrap is available", async () => {
    const h = createHarness();
    try {
      h.publish(false);
      h.publish(true);
      h.setBootstrap({ identity: "ready" });
      const changed = h.runtimeConfig.refreshDisplay({ background: true });
      expect(h.tasks).toHaveLength(1);
      await h.tasks[0]!();
      await changed;
      expect(h.request).toHaveBeenCalledTimes(1);
    } finally {
      h.runtimeConfig.dispose();
    }
  });

  it.each(["during", "after", "in-flight release"] as const)(
    "refreshes a pre-editor plugin invalidation %s an older explicit read",
    async (phase) => {
      const h = createHarness();
      const response = createDeferred<ReturnType<typeof makeSnapshot>>();
      try {
        await h.runtimeConfig.ensureDisplayLoaded();
        h.publish(false);
        h.publish(true);
        expect(h.tasks).toHaveLength(1);
        h.request.mockImplementationOnce(() => response.promise);
        const explicit = h.runtimeConfig.refreshDisplay();
        expect(h.request).toHaveBeenCalledTimes(2);
        if (phase !== "after") {
          h.publish(true, h.client, undefined, { generation: 1 });
        }
        const released = phase === "in-flight release" ? h.tasks[0]!() : undefined;
        response.resolve(makeSnapshot({ raw: '{"count":2}' }));
        await explicit;
        if (phase === "after") {
          h.publish(true, h.client, undefined, { generation: 1 });
        }
        await (released ?? h.tasks[0]!());
        expect(h.request).toHaveBeenCalledTimes(3);
      } finally {
        response.resolve(makeSnapshot());
        h.runtimeConfig.dispose();
      }
    },
  );

  it.each(["during", "after"] as const)(
    "retains a background config change %s an older explicit read",
    async (phase) => {
      const h = createHarness();
      const response = createDeferred<ReturnType<typeof makeSnapshot>>();
      try {
        await h.runtimeConfig.ensureDisplayLoaded();
        h.publish(false);
        h.publish(true);
        h.request.mockImplementationOnce(() => response.promise);
        const explicit = h.runtimeConfig.refreshDisplay();
        const during =
          phase === "during" ? h.runtimeConfig.refreshDisplay({ background: true }) : null;
        response.resolve(makeSnapshot({ raw: '{"count":2}' }));
        await explicit;
        const changed = during ?? h.runtimeConfig.refreshDisplay({ background: true });
        await h.tasks[0]!();
        await changed;
        expect(h.request).toHaveBeenCalledTimes(3);
      } finally {
        response.resolve(makeSnapshot());
        h.runtimeConfig.dispose();
      }
    },
  );

  it("reuses an explicit read started after a pre-editor plugin invalidation", async () => {
    const h = createHarness();
    try {
      await h.runtimeConfig.ensureDisplayLoaded();
      h.publish(false);
      h.publish(true);
      h.publish(true, h.client, undefined, { generation: 1 });
      await h.runtimeConfig.refreshDisplay();
      await h.tasks[0]!();
      expect(h.request).toHaveBeenCalledTimes(2);
    } finally {
      h.runtimeConfig.dispose();
    }
  });

  it("defers an ordinary editor reconnect through the background scheduler", async () => {
    const h = createHarness();
    try {
      await h.runtimeConfig.ensureLoaded();
      expect(h.request).toHaveBeenCalledTimes(1);
      h.publish(false);
      h.publish(true);
      expect(h.request).toHaveBeenCalledTimes(1);
      expect(h.scheduleBackground).toHaveBeenCalledOnce();
      await h.tasks[0]!();
      expect(h.request).toHaveBeenCalledTimes(2);
    } finally {
      h.runtimeConfig.dispose();
    }
  });
});
