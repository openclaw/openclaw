import { EventEmitter } from "node:events";
import { SsrFBlockedError } from "openclaw/plugin-sdk/security-runtime";
import type { Page } from "playwright-core";
import { expect, it, vi } from "vitest";
import "../test-support/browser-security.mock.js";
import * as navigationGuardModule from "./navigation-guard.js";
import { withPageNavigationRequestGuard } from "./pw-session.js";
import { createMockRoute } from "./pw-tools-core.guard-test-support.js";

it("aborts and drains an in-flight document policy check at the guard owner boundary", async () => {
  const route = createMockRoute();
  const handled = Promise.withResolvers<void>();
  const send = vi.fn(async (method: string) => {
    if (method === "Page.getFrameTree") {
      return { frameTree: { frame: { id: "main" } } };
    }
    if (method === "Fetch.failRequest") {
      await route.abort();
      handled.resolve();
    }
    if (method === "Fetch.continueRequest") {
      await route.continue();
    }
    return {};
  });
  const session = Object.assign(new EventEmitter(), { send, detach: vi.fn(async () => {}) });
  const page = Object.assign(new EventEmitter(), {
    url: () => "about:blank",
    isClosed: () => false,
    context: () => ({ newCDPSession: async () => session }),
  }) as unknown as Page;
  const controller = new AbortController();
  const abortReason = new Error("caller aborted during policy check");
  const { promise: policyStarted, resolve: resolvePolicyStarted } = Promise.withResolvers<void>();
  const policy = Promise.withResolvers<void>();
  let dispatched: Promise<void> | undefined;
  let guarded: Promise<void> | undefined;
  const assertNavigationAllowedSpy = vi
    .spyOn(navigationGuardModule, "assertBrowserNavigationAllowed")
    .mockImplementationOnce(({ signal }) => {
      signal?.addEventListener("abort", () => policy.reject(signal.reason), { once: true });
      resolvePolicyStarted();
      return policy.promise;
    });

  try {
    guarded = withPageNavigationRequestGuard({
      page,
      ssrfPolicy: { dangerouslyAllowPrivateNetwork: false },
      signal: controller.signal,
      action: async () => {
        session.emit("Fetch.requestPaused", {
          requestId: "document",
          resourceType: "Document",
          frameId: "main",
          request: { url: "https://93.184.216.34/page" },
        });
        dispatched = handled.promise;
      },
    });

    await policyStarted;
    controller.abort(abortReason);
    await expect(guarded).rejects.toBe(abortReason);
    await expect(dispatched).resolves.toBeUndefined();

    expect(route.abort).toHaveBeenCalledOnce();
    expect(route.fallback).not.toHaveBeenCalled();
    expect(route.continue).not.toHaveBeenCalled();
  } finally {
    policy.resolve();
    await dispatched?.catch(() => {});
    await guarded?.catch(() => {});
    assertNavigationAllowedSpy.mockRestore();
  }
});

function createDocumentGuardHarness() {
  const failed: Array<{ requestId: string; errorReason: string }> = [];
  const send = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (method === "Page.getFrameTree") {
      return { frameTree: { frame: { id: "main" } } };
    }
    if (method === "Fetch.failRequest") {
      failed.push({
        requestId: String(params?.requestId),
        errorReason: String(params?.errorReason),
      });
    }
    return {};
  });
  const session = Object.assign(new EventEmitter(), { send, detach: vi.fn(async () => {}) });
  const page = Object.assign(new EventEmitter(), {
    url: () => "about:blank",
    isClosed: () => false,
    context: () => ({ newCDPSession: async () => session }),
  }) as unknown as Page;
  const emitDocument = (frameId: string, url: string) =>
    session.emit("Fetch.requestPaused", {
      requestId: `${frameId}-document`,
      resourceType: "Document",
      frameId,
      request: { url },
    });
  return { page, failed, emitDocument };
}

it("cancels a policy-denied subframe document without failing the guarded action", async () => {
  const { page, failed, emitDocument } = createDocumentGuardHarness();
  const onPolicyDenied = vi.fn();
  const onPolicyCheckStarted = vi.fn();
  const assertNavigationAllowedSpy = vi
    .spyOn(navigationGuardModule, "assertBrowserNavigationAllowed")
    .mockRejectedValueOnce(new SsrFBlockedError("Blocked: resolves to private address"));

  try {
    await expect(
      withPageNavigationRequestGuard({
        page,
        ssrfPolicy: { dangerouslyAllowPrivateNetwork: false },
        tolerateSubframeDenial: true,
        onPolicyDenied,
        onPolicyCheckStarted,
        action: async () => {
          emitDocument("ad-frame", "https://ads.example.test/frame");
          return "done";
        },
      }),
    ).resolves.toBe("done");

    expect(failed).toEqual([{ requestId: "ad-frame-document", errorReason: "Aborted" }]);
    expect(onPolicyDenied).not.toHaveBeenCalled();
    expect(onPolicyCheckStarted).not.toHaveBeenCalled();
  } finally {
    assertNavigationAllowedSpy.mockRestore();
  }
});

it("keeps notifying and failing on a denied subframe document unless the caller tolerates it", async () => {
  const { page, emitDocument } = createDocumentGuardHarness();
  const onPolicyDenied = vi.fn();
  const onPolicyCheckStarted = vi.fn();
  const assertNavigationAllowedSpy = vi
    .spyOn(navigationGuardModule, "assertBrowserNavigationAllowed")
    .mockRejectedValueOnce(new SsrFBlockedError("Blocked: resolves to private address"));

  try {
    await expect(
      withPageNavigationRequestGuard({
        page,
        ssrfPolicy: { dangerouslyAllowPrivateNetwork: false },
        onPolicyDenied,
        onPolicyCheckStarted,
        action: async () => {
          emitDocument("ad-frame", "https://ads.example.test/frame");
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 0);
          });
        },
      }),
    ).rejects.toBeInstanceOf(SsrFBlockedError);

    expect(onPolicyCheckStarted).toHaveBeenCalledTimes(1);
    expect(onPolicyDenied).toHaveBeenCalledWith(expect.objectContaining({ state: "detected" }));
  } finally {
    assertNavigationAllowedSpy.mockRestore();
  }
});

it("still fails the guarded action when a policy-denied document is top-level", async () => {
  const { page, emitDocument } = createDocumentGuardHarness();
  const assertNavigationAllowedSpy = vi
    .spyOn(navigationGuardModule, "assertBrowserNavigationAllowed")
    .mockRejectedValueOnce(new SsrFBlockedError("Blocked: resolves to private address"));

  try {
    await expect(
      withPageNavigationRequestGuard({
        page,
        ssrfPolicy: { dangerouslyAllowPrivateNetwork: false },
        tolerateSubframeDenial: true,
        action: async () => {
          emitDocument("main", "http://192.168.15.250/");
        },
      }),
    ).rejects.toBeInstanceOf(SsrFBlockedError);
  } finally {
    assertNavigationAllowedSpy.mockRestore();
  }
});
