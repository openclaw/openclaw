import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { restoreMocksAndEnvs } from "../test-utils/mock-cleanup.js";

let resolveContainerPublishedGatewayPort: typeof import("./container-environment.js").resolveContainerPublishedGatewayPort;
let isContainerEnvironment: typeof import("./container-environment.js").isContainerEnvironment;

beforeEach(async () => {
  vi.resetModules();
  vi.stubEnv("FLY_MACHINE_ID", undefined);
  vi.stubEnv("FLY_APP_NAME", undefined);
  ({ isContainerEnvironment, resolveContainerPublishedGatewayPort } =
    await import("./container-environment.js"));
});

afterEach(restoreMocksAndEnvs);

function mockCgroup(contents: string) {
  vi.spyOn(fs, "accessSync").mockImplementation(() => {
    throw new Error("ENOENT");
  });
  return vi.spyOn(fs, "readFileSync").mockReturnValue(contents);
}

describe("isContainerEnvironment", () => {
  it("returns true when /run/.containerenv exists", () => {
    vi.spyOn(fs, "accessSync").mockImplementation((filePath: unknown) => {
      if (filePath === "/run/.containerenv") {
        return undefined;
      }
      throw new Error("ENOENT");
    });
    expect(isContainerEnvironment()).toBe(true);
  });

  it("keeps Fly detection scoped to the launch environment when caching host facts", () => {
    const readCgroup = mockCgroup("0::/\n");
    expect(isContainerEnvironment({})).toBe(false);
    expect(isContainerEnvironment({ FLY_MACHINE_ID: "instance", FLY_APP_NAME: "app" })).toBe(true);
    expect(isContainerEnvironment({})).toBe(false);
    expect(readCgroup).toHaveBeenCalledOnce();
  });

  it("returns true on Fly Machines without Docker sentinel files", () => {
    mockCgroup("10:cpuset:/\n9:perf_event:/\n8:memory:/\n0::/\n");
    vi.stubEnv("FLY_MACHINE_ID", "3d8d5459a03038");
    vi.stubEnv("FLY_APP_NAME", "openclaw-test");
    expect(isContainerEnvironment()).toBe(true);
  });

  it.each([
    ["12:memory:/user.slice\n", false],
    ["12:memory:/docker/abc123def456\n", true],
  ] as const)("detects and caches cgroup %s as %s", (contents, expected) => {
    const readCgroup = mockCgroup(contents);
    expect(isContainerEnvironment()).toBe(expected);
    expect(isContainerEnvironment()).toBe(expected);
    expect(readCgroup).toHaveBeenCalledOnce();
  });
});

describe("resolveContainerPublishedGatewayPort", () => {
  it("ignores a launcher port outside a container", () => {
    mockCgroup("12:memory:/user.slice\n");
    vi.stubEnv("OPENCLAW_CONTAINER_PUBLISHED_GATEWAY_PORT", "29683");
    expect(resolveContainerPublishedGatewayPort()).toBeUndefined();
  });

  it.each([
    ["29683", 29683],
    ["127.0.0.1:29683", 29683],
    ["0.0.0.0:29683", 29683],
    ["192.0.2.1:29683", undefined],
    ["29683-29684", undefined],
    ["0", undefined],
    ["65536", undefined],
    ["", undefined],
  ])("accepts only localhost-published TCP ports: %s", (raw, expected) => {
    mockCgroup("12:memory:/docker/abc123def456\n");
    vi.stubEnv("OPENCLAW_CONTAINER_PUBLISHED_GATEWAY_PORT", raw);
    expect(resolveContainerPublishedGatewayPort()).toBe(expected);
  });
});
