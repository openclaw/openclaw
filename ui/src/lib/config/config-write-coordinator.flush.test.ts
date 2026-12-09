// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import {
  createConfigServerMock,
  createDeferredSetServerMock,
  createConfigCapabilityHarness,
} from "./config-test-harness.ts";

describe("config form commit flush", () => {
  it("keeps a field-reported save uncertain without taking over an unrelated failure", async () => {
    const server = createConfigServerMock();
    const request = vi.fn(async (method: string, params?: unknown) => {
      if (method === "config.set") {
        throw new GatewayRequestError({ code: "UNAVAILABLE", message: "Request timed out" });
      }
      return server.request(method, params);
    });
    const { runtimeConfig } = createConfigCapabilityHarness(
      request as GatewayBrowserClient["request"],
    );
    await runtimeConfig.ensureLoaded();
    const report = vi.fn(() => true);
    runtimeConfig.patchForm(["count"], 2);
    await expect(runtimeConfig.flushFormChanges(report)).resolves.toBe(false);
    expect(report).toHaveBeenCalledExactlyOnceWith("unconfirmed");
    expect(runtimeConfig.state.configAutoSaveStatus).toBe("unconfirmed");
    expect(runtimeConfig.state.lastError).toBeNull();
    report.mockClear();
    await expect(runtimeConfig.discardFormValue(["count"], report)).resolves.toBe(false);
    expect(report).toHaveBeenCalledExactlyOnceWith("unconfirmed");
    expect(runtimeConfig.state.configForm).toEqual({ count: 2 });
    expect(request.mock.calls.filter(([method]) => method === "config.set")).toHaveLength(1);

    runtimeConfig.patchForm(["label"], "Unrelated draft");
    await expect(runtimeConfig.flushFormChanges()).resolves.toBe(false);
    expect(report).toHaveBeenCalledOnce();
    expect(runtimeConfig.state.configAutoSaveStatus).toBe("error");
    expect(runtimeConfig.state.lastError).toContain("Request timed out");
    expect(runtimeConfig.state.configForm).toEqual({ count: 2, label: "Unrelated draft" });
    runtimeConfig.dispose();
  });

  it("flushes a field commit immediately and waits for the acknowledged trailing draft", async () => {
    vi.useFakeTimers();
    const { request, submissions, firstSet } = createDeferredSetServerMock();
    const { runtimeConfig } = createConfigCapabilityHarness(
      request as GatewayBrowserClient["request"],
    );
    await runtimeConfig.ensureLoaded();
    runtimeConfig.patchForm(["count"], 2);
    const committed = vi.fn();
    const first = runtimeConfig.flushFormChanges().then(committed);
    expect(submissions).toHaveLength(1);
    expect(committed).not.toHaveBeenCalled();
    runtimeConfig.patchForm(["count"], 3);
    const second = runtimeConfig.flushFormChanges();
    expect(submissions).toHaveLength(1);
    firstSet.resolve({});
    await first;
    await expect(second).resolves.toBe(true);
    expect(committed).toHaveBeenCalledExactlyOnceWith(true);
    expect(submissions).toEqual([
      { raw: '{\n  "count": 2\n}\n', baseHash: "hash-1" },
      { raw: '{\n  "count": 3\n}\n', baseHash: "hash-2" },
    ]);
    expect(runtimeConfig.state.configFormDirty).toBe(false);
    runtimeConfig.dispose();
  });

  it("does not flush a retained draft into a replacement Gateway client", async () => {
    vi.useFakeTimers();
    const server = createConfigServerMock();
    const { runtimeConfig, publish } = createConfigCapabilityHarness(
      server.request as GatewayBrowserClient["request"],
    );
    await runtimeConfig.ensureLoaded();
    runtimeConfig.patchForm(["count"], 2);
    publish(false);
    publish(true, createTestGatewayClient(server.request as GatewayBrowserClient["request"]));
    await vi.advanceTimersByTimeAsync(0);
    await expect(runtimeConfig.flushFormChanges()).resolves.toBe(false);
    expect(server.submissions).toHaveLength(0);
    expect(runtimeConfig.state.configAutoSaveStatus).toBe("paused");
    expect(runtimeConfig.state.configForm).toEqual({ count: 2 });
    runtimeConfig.dispose();
  });
});
