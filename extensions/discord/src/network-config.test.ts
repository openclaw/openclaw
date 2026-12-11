// Discord tests cover network config plugin behavior.
import type * as dns from "node:dns";
import type { LookupFn } from "openclaw/plugin-sdk/ssrf-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";

const { endpointDnsLookup } = vi.hoisted(() => ({ endpointDnsLookup: vi.fn<LookupFn>() }));
vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns/promises")>();
  return {
    ...actual,
    lookup: endpointDnsLookup,
    default: { ...actual, lookup: endpointDnsLookup },
  };
});

const dnsMocks = vi.hoisted(() => ({
  lookup: vi.fn(),
}));

vi.mock("node:dns", async () => {
  const actual = await vi.importActual<typeof import("node:dns")>("node:dns");
  return {
    ...actual,
    lookup: dnsMocks.lookup,
  };
});

import { createDiscordDnsLookup, createDiscordEndpointDnsLookup } from "./network-config.js";

describe("createDiscordEndpointDnsLookup", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    { hostname: "gateway.lan", address: "10.0.0.8", allowed: true },
    { hostname: "gateway", address: "10.0.0.8", allowed: true },
    { hostname: "gateway.example.com", address: "10.0.0.8", allowed: true },
    { hostname: "gateway.lan", address: "169.254.169.254", allowed: false },
    { hostname: "other.example.com", address: "10.0.0.8", allowed: false },
  ])("guards $hostname resolving to $address", async ({ hostname, address, allowed }) => {
    endpointDnsLookup.mockResolvedValue([{ address, family: 4 }]);
    const endpointLookup = createDiscordEndpointDnsLookup(
      new URL(`wss://${hostname === "other.example.com" ? "gateway.lan" : hostname}:8443`),
    );
    const resolving = new Promise((resolve, reject) => {
      endpointLookup(hostname, {}, (error, resolved) =>
        error ? reject(error) : resolve(resolved),
      );
    });
    if (allowed) {
      await expect(resolving).resolves.toBe(address);
    } else {
      await expect(resolving).rejects.toThrow(/private|special-use|metadata|allowlist/i);
    }
  });
});

describe("createDiscordDnsLookup", () => {
  afterEach(() => {
    dnsMocks.lookup.mockReset();
  });

  it("returns reordered address arrays when the caller requests all addresses", async () => {
    dnsMocks.lookup.mockImplementation((_hostname: string, options: unknown, callback: unknown) => {
      expect(options).toEqual({ all: true });
      (callback as (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void)(
        null,
        [
          { address: "2606:4700::6810:1234", family: 6 },
          { address: "162.159.135.232", family: 4 },
        ],
      );
    });

    const lookup = createDiscordDnsLookup();
    const addresses = await new Promise<dns.LookupAddress[]>((resolve, reject) => {
      lookup("discord.com", { all: true }, (err, result) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(result as dns.LookupAddress[]);
      });
    });

    expect(addresses).toEqual([
      { address: "162.159.135.232", family: 4 },
      { address: "2606:4700::6810:1234", family: 6 },
    ]);
  });

  it("returns the first reordered IPv4 address for scalar lookups", async () => {
    dnsMocks.lookup.mockImplementation(
      (_hostname: string, _options: unknown, callback: unknown) => {
        (callback as (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void)(
          null,
          [
            { address: "2606:4700::6810:1234", family: 6 },
            { address: "162.159.135.232", family: 4 },
          ],
        );
      },
    );

    const lookup = createDiscordDnsLookup();
    const result = await new Promise<{ address: string; family: number }>((resolve, reject) => {
      lookup("gateway.discord.gg", {}, (err, address, family) => {
        if (err) {
          reject(err);
          return;
        }
        if (typeof address !== "string" || typeof family !== "number") {
          reject(new Error("Expected scalar lookup result"));
          return;
        }
        resolve({ address, family });
      });
    });

    expect(result).toEqual({ address: "162.159.135.232", family: 4 });
  });

  it("delegates non-Discord hostnames unchanged", () => {
    const callback = vi.fn();
    const options = { all: true };
    const lookup = createDiscordDnsLookup();

    lookup("example.com", options, callback);

    expect(dnsMocks.lookup).toHaveBeenCalledWith("example.com", options, callback);
  });
});
