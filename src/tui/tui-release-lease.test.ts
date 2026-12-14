import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  collectPackageReleases,
  PACKAGE_RELEASE_MIN_AGE_MS,
} from "../infra/package-release-retention.js";
import { createPackageReleasePrefixFixture } from "../infra/package-release-slot.test-support.js";

const harness = vi.hoisted(() => ({
  installRoot: null as string | null,
  onConnect: async () => {},
}));

// mock-isolation: the TUI resolves its serving release from its own module URL.
vi.mock("../infra/openclaw-root.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/openclaw-root.js")>()),
  resolveOpenClawPackageRootSync: () => harness.installRoot,
}));
// mock-isolation: stop at Gateway connect instead of opening a socket.
vi.mock("./gateway-chat.js", () => ({
  GatewayChatClient: {
    connect: async () => {
      await harness.onConnect();
      throw new Error("synthetic connect stop");
    },
  },
}));

import { runTui } from "./tui.js";

let dir: string;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-tui-release-lease-")));
});
afterEach(() => {
  harness.installRoot = null;
  fs.rmSync(dir, { recursive: true, force: true });
});

it("keeps the release a running TUI loads from until the TUI exits", async () => {
  const fixture = createPackageReleasePrefixFixture(dir);
  const running = fixture.addRelease("running", "2026.11.3");
  fixture.addRelease("next", "2026.12.1");
  fixture.linkTo("running");
  harness.installRoot = running;
  const collect = () =>
    collectPackageReleases({
      slot: fixture.slot,
      prefix: fixture.prefix,
      readOpenRuns: async () => [],
      now: Date.now() + PACKAGE_RELEASE_MIN_AGE_MS + 60_000,
    });
  let collectedWhileRunning: string[] | undefined;
  harness.onConnect = async () => {
    fixture.linkTo("next");
    collectedWhileRunning = (await collect()).removed;
  };

  await expect(runTui({ config: {} })).rejects.toThrow("synthetic connect stop");

  expect(collectedWhileRunning).toEqual([]);
  expect((await collect()).removed).toEqual([path.join(fixture.prefix, "releases", "running")]);
});
