import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createNativeResourceAuthority } from "./resource-authority.js";
import { fitsBrokerSocketPath } from "./socket-directory.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

it.skipIf(process.platform === "win32")(
  "keeps the resource socket directory in the configured temp directory when the path fits",
  () => {
    const root = "/tmp";
    vi.stubEnv("TMPDIR", root);
    const authority = createNativeResourceAuthority();
    expect(authority.directory).toBeDefined();
    expect(authority.directory!.startsWith(`${root}${path.sep}`)).toBe(true);
    expect(fitsBrokerSocketPath(authority.directory!, "resource.sock")).toBe(true);
    expect(authority.directoryFallback).toBeUndefined();
  },
);

it.skipIf(process.platform === "win32")(
  "records the configured temp directory when the resource socket directory falls back to /tmp",
  () => {
    const long =
      "/private/var/folders/long-lived-temporary-root/a-private-long-temporary-directory-for-the-openclaw-socket-fallback";
    vi.stubEnv("TMPDIR", long);
    const authority = createNativeResourceAuthority();
    expect(Buffer.byteLength(long)).toBeGreaterThan(99);
    expect(authority.directory!.startsWith(`/tmp${path.sep}`)).toBe(true);
    expect(authority.directoryFallback).toEqual({ configuredTempDirectory: long });
  },
);

it("keeps windows free of a socket directory", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "win32" });
  try {
    expect(createNativeResourceAuthority().directory).toBeUndefined();
    expect(createNativeResourceAuthority().directoryFallback).toBeUndefined();
  } finally {
    Object.defineProperty(process, "platform", platform!);
  }
});
