import { describe, expect, it } from "vitest";
import { SsrFBlockedError } from "../infra/net/ssrf.js";
import { withModelProviderNetworkRemediation } from "./provider-network-policy.js";

function refusedConnectionError(address: string, port: number) {
  return Object.assign(new TypeError("fetch failed"), {
    cause: Object.assign(new Error(`connect ECONNREFUSED ${address}:${port}`), {
      code: "ECONNREFUSED",
      syscall: "connect",
      address,
      port,
    }),
  });
}

const REFUSED_CODE = Symbol.for("openclaw.local_model_connection_refused");

describe("withModelProviderNetworkRemediation local refusal", () => {
  it.each([
    ["http://127.0.0.1:45000/v1", "127.0.0.1", 45000],
    ["http://localhost:45000/v1", "127.0.0.1", 45000],
    ["http://localhost:45000/v1", "::1", 45000],
    ["http://[::1]:45000/v1", "::1", 45000],
    ["https://localhost/v1", "127.0.0.1", 443],
  ])("marks a refusal at the configured loopback endpoint %s (%s)", (baseUrl, address, port) => {
    const error = refusedConnectionError(address, port);
    const remediated = withModelProviderNetworkRemediation(error, {
      baseUrl,
      providerId: "proofsrv",
      url: `${baseUrl}/chat/completions`,
    });
    expect(remediated).not.toBe(error);
    expect(remediated).toMatchObject({
      code: REFUSED_CODE,
      message: `connect ECONNREFUSED ${address}:${port}`,
    });
    expect(remediated).toBeInstanceOf(Error);
    if (remediated instanceof Error) {
      expect(remediated.cause).toBe(error);
    }
  });

  it("marks a localhost refusal carried by an aggregate of refused addresses", () => {
    const inner = Object.assign(new Error("connect ECONNREFUSED ::1:45000"), {
      code: "ECONNREFUSED",
      syscall: "connect",
      address: "::1",
      port: 45000,
    });
    const error = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new AggregateError([inner], ""), { code: "ECONNREFUSED" }),
    });
    const remediated = withModelProviderNetworkRemediation(error, {
      baseUrl: "http://localhost:45000/v1",
      providerId: "proofsrv",
      url: "http://localhost:45000/v1/chat/completions",
    });
    expect(remediated).toMatchObject({
      code: REFUSED_CODE,
      message: "connect ECONNREFUSED ::1:45000",
    });
  });

  it("keeps a mixed address-family failure generic when one socket refuses and another times out", () => {
    const refused = Object.assign(new Error("connect ECONNREFUSED ::1:45000"), {
      code: "ECONNREFUSED",
      syscall: "connect",
      address: "::1",
      port: 45000,
    });
    const timedOut = Object.assign(new Error("connect ETIMEDOUT 127.0.0.1:45000"), {
      code: "ETIMEDOUT",
      syscall: "connect",
      address: "127.0.0.1",
      port: 45000,
    });
    const error = Object.assign(new TypeError("fetch failed"), {
      cause: new AggregateError([refused, timedOut], ""),
    });
    const remediated = withModelProviderNetworkRemediation(error, {
      baseUrl: "http://localhost:45000/v1",
      providerId: "proofsrv",
      url: "http://localhost:45000/v1/chat/completions",
    });
    expect(remediated).toBe(error);
  });

  it.each(["ETIMEDOUT", "ECONNREFUSED"] as const)(
    "keeps guidance generic when a socket outside the configured endpoint fails with %s beside a loopback refusal",
    (outsideCode) => {
      const refused = Object.assign(new Error("connect ECONNREFUSED ::1:45000"), {
        code: "ECONNREFUSED",
        syscall: "connect",
        address: "::1",
        port: 45000,
      });
      const outside = Object.assign(new Error(`connect ${outsideCode} 93.184.216.34:45000`), {
        code: outsideCode,
        syscall: "connect",
        address: "93.184.216.34",
        port: 45000,
      });
      const error = Object.assign(new TypeError("fetch failed"), {
        cause: new AggregateError([refused, outside], ""),
      });
      expect(
        withModelProviderNetworkRemediation(error, {
          baseUrl: "http://localhost:45000/v1",
          providerId: "proofsrv",
          url: "http://localhost:45000/v1/chat/completions",
        }),
      ).toBe(error);
    },
  );

  it("marks a localhost refusal when every address-family attempt refuses", () => {
    const refusedV6 = Object.assign(new Error("connect ECONNREFUSED ::1:45000"), {
      code: "ECONNREFUSED",
      syscall: "connect",
      address: "::1",
      port: 45000,
    });
    const refusedV4 = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:45000"), {
      code: "ECONNREFUSED",
      syscall: "connect",
      address: "127.0.0.1",
      port: 45000,
    });
    const error = Object.assign(new TypeError("fetch failed"), {
      cause: new AggregateError([refusedV6, refusedV4], ""),
    });
    const remediated = withModelProviderNetworkRemediation(error, {
      baseUrl: "http://localhost:45000/v1",
      providerId: "proofsrv",
      url: "http://localhost:45000/v1/chat/completions",
    });
    expect(remediated).toMatchObject({ code: REFUSED_CODE });
  });

  it("leaves an aggregate refusal from a redirected loopback hop untouched", () => {
    const inner = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:45999"), {
      code: "ECONNREFUSED",
      syscall: "connect",
      address: "127.0.0.1",
      port: 45999,
    });
    const error = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new AggregateError([inner], ""), { code: "ECONNREFUSED" }),
    });
    expect(
      withModelProviderNetworkRemediation(error, {
        baseUrl: "http://localhost:45000/v1",
        providerId: "proofsrv",
        url: "http://localhost:45000/v1/chat/completions",
      }),
    ).toBe(error);
  });

  it("leaves a refusal from a redirected loopback hop untouched", () => {
    const error = refusedConnectionError("127.0.0.1", 45999);
    expect(
      withModelProviderNetworkRemediation(error, {
        baseUrl: "http://127.0.0.1:45000/v1",
        providerId: "proofsrv",
        url: "http://127.0.0.1:45000/v1/chat/completions",
      }),
    ).toBe(error);
  });

  it("leaves a refusal at another loopback address untouched", () => {
    const error = refusedConnectionError("127.0.0.2", 45000);
    expect(
      withModelProviderNetworkRemediation(error, {
        baseUrl: "http://127.0.0.1:45000/v1",
        providerId: "proofsrv",
        url: "http://127.0.0.1:45000/v1/chat/completions",
      }),
    ).toBe(error);
  });

  it("leaves a refusal without socket endpoint fields untouched", () => {
    const error = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
    });
    expect(
      withModelProviderNetworkRemediation(error, {
        baseUrl: "http://127.0.0.1:45000/v1",
        providerId: "proofsrv",
        url: "http://127.0.0.1:45000/v1/chat/completions",
      }),
    ).toBe(error);
  });

  it("leaves a refusal at a redirected origin untouched", () => {
    const error = refusedConnectionError("127.0.0.1", 45000);
    expect(
      withModelProviderNetworkRemediation(error, {
        baseUrl: "https://models.example.com/v1",
        providerId: "proofsrv",
        url: "http://127.0.0.1:45000/v1/chat/completions",
      }),
    ).toBe(error);
  });

  it("leaves a refusal at a non-loopback endpoint untouched", () => {
    const error = refusedConnectionError("192.168.1.50", 45000);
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
    const error = refusedConnectionError("127.0.0.1", 45000);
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
    expect(remediated).toMatchObject({
      message: expect.stringContaining("local-use NAT64 origin"),
    });
  });
});
