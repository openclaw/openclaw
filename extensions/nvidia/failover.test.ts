import { registerSingleProviderPlugin } from "openclaw/plugin-sdk/plugin-test-runtime";
import { beforeEach, describe, expect, it } from "vitest";
import nvidiaPlugin from "./index.js";

describe("nvidia provider failover classification", () => {
  let provider: Awaited<ReturnType<typeof registerSingleProviderPlugin>>;
  beforeEach(async () => {
    provider = await registerSingleProviderPlugin(nvidiaPlugin);
  });
  const classify = (errorMessage: string) =>
    provider.classifyFailoverReason?.({ provider: "nvidia", errorMessage } as never);

  it("treats the DEGRADED function 400 as a transient outage so the fallback model runs", () => {
    expect(classify("Function id '<uuid>': DEGRADED function cannot be invoked")).toBe(
      "overloaded",
    );
    expect(classify("degraded function cannot be invoked")).toBe("overloaded");
  });

  it("leaves genuine format errors and other provider failures untouched", () => {
    expect(classify("invalid_request_error: messages: field required")).toBeUndefined();
    expect(classify("Model nvidia/unknown is not available")).toBeUndefined();
  });
});
