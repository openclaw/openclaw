import { describe, expect, it } from "vitest";
import { SsrFBlockedError } from "../infra/net/ssrf.js";
import { withModelProviderNetworkRemediation } from "./provider-network-policy.js";

function refusedConnectionError(address: string) {
  return Object.assign(new TypeError("fetch failed"), {
    cause: Object.assign(new Error(`connect ECONNREFUSED ${address}`), {
      code: "ECONNREFUSED",
    }),
  });
}

const REFUSED_CODE = Symbol.for("openclaw.local_model_connection_refused");

describe("withModelProviderNetworkRemediation local refusal", () => {
  it.each([
    ["http://127.0.0.1:45000/v1", "127.0.0.1:45000"],
    ["http://localhost:45000/v1", "localhost:45000"],
    ["http://[::1]:45000/v1", "[::1]:45000"],
  ])("marks a refusal at the configured loopback endpoint %s", (baseUrl, address) => {
    const error = refusedConnectionError(address);
    const remediated = withModelProviderNetworkRemediation(error, {
      baseUrl,
      providerId: "proofsrv",
      url: `${baseUrl}/chat/completions`,
    });
    expect(remediated).not.toBe(error);
    expect((remediated as { code?: symbol }).code).toBe(REFUSED_CODE);
    expect((remediated as Error).message).toBe(`connect ECONNREFUSED ${address}`);
    expect((remediated as { cause?: unknown }).cause).toBe(error);
  });

  it("leaves a refusal at a redirected origin untouched", () => {
    const error = refusedConnectionError("127.0.0.1:45000");
    expect(
      withModelProviderNetworkRemediation(error, {
        baseUrl: "https://models.example.com/v1",
        providerId: "proofsrv",
        url: "http://127.0.0.1:45000/v1/chat/completions",
      }),
    ).toBe(error);
  });

  it("leaves a refusal at a non-loopback endpoint untouched", () => {
    const error = refusedConnectionError("192.168.1.50:45000");
    expect(
      withModelProviderNetworkRemediation(error, {
        baseUrl: "http://192.168.1.50:45000/v1",
        providerId: "proofsrv",
        url: "http://192.168.1.50:45000/v1/chat/completions",
      }),
    ).toBe(error);
  });

  it.each([
    ["managedLocalService", { managedLocalService: true }],
    ["proxied", { proxied: true }],
  ])("leaves a loopback untouched when %s is active", (_name, flags) => {
    const error = refusedConnectionError("127.0.0.1:45000");
    expect(
      withModelProviderNetworkRemediation(error, {
        baseUrl: "http://127.0.0.1:45000/v1",
        providerId: "proofsrv",
        url: "http://127.0.0.1:45000/v1/chat/completions",
        ...flags,
      }),
    ).toBe(error);
  });

  it("leaves a non-refusal transport failure untouched", () => {
    const error = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
    });
    expect(
      withModelProviderNetworkRemediation(error, {
        baseUrl: "http://127.0.0.1:45000/v1",
        providerId: "proofsrv",
        url: "http://127.0.0.1:45000/v1/chat/completions",
      }),
    ).toBe(error);
  });

  it("keeps the NAT64 block remediation for a blocked configured origin", () => {
    const error = new SsrFBlockedError("blocked");
    const remediated = withModelProviderNetworkRemediation(error, {
      baseUrl: "http://[64:ff9b:1::7f00:1]:45000/v1",
      providerId: "proofsrv",
      url: "http://[64:ff9b:1::7f00:1]:45000/v1/chat/completions",
    });
    expect(remediated).toBeInstanceOf(SsrFBlockedError);
    expect((remediated as Error).message).toContain("local-use NAT64 origin");
  });
});
