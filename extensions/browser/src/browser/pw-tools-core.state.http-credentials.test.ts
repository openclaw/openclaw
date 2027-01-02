import type { Browser, BrowserContext } from "playwright-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getFenceHttpCredentials,
  hasFenceHttpCredentials,
  markRelayBrowser,
  onChange,
} from "./pw-session-http-auth.js";

const stateMocks = vi.hoisted(() => ({
  ensurePageState: vi.fn<() => Record<string, unknown>>(),
  getPageForTargetId: vi.fn<() => Promise<unknown>>(),
}));

vi.mock("./pw-session.js", () => ({
  ensurePageState: stateMocks.ensurePageState,
  getPageForTargetId: stateMocks.getPageForTargetId,
}));

import { setHttpCredentialsViaPlaywright } from "./pw-tools-core.state.js";

const target = { cdpPolicy: {}, cdpUrl: "http://127.0.0.1:9222", targetId: "tab-1" };

function createContextFixture(options: { relay?: boolean; includeBrowserMethod?: boolean } = {}) {
  const browser = {} as Browser;
  if (options.relay) {
    markRelayBrowser(browser);
  }
  const setHTTPCredentials = vi.fn<
    (credentials: { username: string; password: string } | null) => Promise<void>
  >(async () => {});
  const context = {
    setHTTPCredentials,
    ...(options.includeBrowserMethod === false ? {} : { browser: () => browser }),
  };
  const page = { context: () => context };
  stateMocks.getPageForTargetId.mockResolvedValue(page);
  return {
    browser,
    context: context as unknown as BrowserContext,
    setHTTPCredentials,
  };
}

describe("setHttpCredentialsViaPlaywright", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stateMocks.ensurePageState.mockReturnValue({});
  });

  it("updates both Playwright and fence credentials on direct CDP connections", async () => {
    const fixture = createContextFixture();

    await setHttpCredentialsViaPlaywright({
      ...target,
      username: "alice",
      password: "secret",
    });
    expect(fixture.setHTTPCredentials).toHaveBeenCalledOnce();
    expect(fixture.setHTTPCredentials).toHaveBeenCalledWith({
      username: "alice",
      password: "secret",
    });
    expect(getFenceHttpCredentials(fixture.context)).toStrictEqual({
      username: "alice",
      password: "secret",
    });

    await setHttpCredentialsViaPlaywright({ ...target, clear: true });
    expect(fixture.setHTTPCredentials).toHaveBeenCalledTimes(2);
    expect(fixture.setHTTPCredentials).toHaveBeenLastCalledWith(null);
    expect(hasFenceHttpCredentials(fixture.context)).toBe(false);
  });

  it("updates only fence credentials on extension relay browsers", async () => {
    const fixture = createContextFixture({ relay: true });

    await setHttpCredentialsViaPlaywright({
      ...target,
      username: "relay-user",
      password: "relay-password",
    });
    expect(fixture.setHTTPCredentials).not.toHaveBeenCalled();
    expect(getFenceHttpCredentials(fixture.context)).toStrictEqual({
      username: "relay-user",
      password: "relay-password",
    });

    await setHttpCredentialsViaPlaywright({ ...target, clear: true });
    expect(fixture.setHTTPCredentials).not.toHaveBeenCalled();
    expect(hasFenceHttpCredentials(fixture.context)).toBe(false);
  });

  it("validates username before mutating Playwright or fence credentials", async () => {
    const fixture = createContextFixture();

    await expect(
      setHttpCredentialsViaPlaywright({ ...target, password: "only-password" }),
    ).rejects.toThrow("username is required (or set clear=true)");
    expect(fixture.setHTTPCredentials).not.toHaveBeenCalled();
    expect(hasFenceHttpCredentials(fixture.context)).toBe(false);
  });

  it("rolls back Playwright and fence credentials when fence sync fails on set", async () => {
    const fixture = createContextFixture();
    await setHttpCredentialsViaPlaywright({
      ...target,
      username: "initial",
      password: "old",
    });

    const listener = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("fence update failed"))
      .mockResolvedValue(undefined);
    const stop = onChange(fixture.context, listener);
    try {
      await expect(
        setHttpCredentialsViaPlaywright({
          ...target,
          username: "replacement",
          password: "new",
        }),
      ).rejects.toThrow("fence update failed");
    } finally {
      stop();
    }

    expect(fixture.setHTTPCredentials.mock.calls).toStrictEqual([
      [{ username: "initial", password: "old" }],
      [{ username: "replacement", password: "new" }],
      [{ username: "initial", password: "old" }],
    ]);
    expect(getFenceHttpCredentials(fixture.context)).toStrictEqual({
      username: "initial",
      password: "old",
    });
  });

  it("rolls back Playwright credentials to null when initial set fails in fence sync", async () => {
    const fixture = createContextFixture();
    const listener = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("initial fence failure"))
      .mockResolvedValue(undefined);
    const stop = onChange(fixture.context, listener);
    try {
      await expect(
        setHttpCredentialsViaPlaywright({
          ...target,
          username: "alice",
          password: "secret",
        }),
      ).rejects.toThrow("initial fence failure");
    } finally {
      stop();
    }

    expect(fixture.setHTTPCredentials.mock.calls).toStrictEqual([
      [{ username: "alice", password: "secret" }],
      [null],
    ]);
    expect(hasFenceHttpCredentials(fixture.context)).toBe(false);
  });

  it("clears Playwright credentials and keeps fence cleared on clear failure", async () => {
    const fixture = createContextFixture();
    await setHttpCredentialsViaPlaywright({
      ...target,
      username: "alice",
      password: "secret",
    });

    const stop = onChange(
      fixture.context,
      vi.fn<() => Promise<void>>().mockRejectedValue(new Error("clear sync failed")),
    );
    try {
      await expect(setHttpCredentialsViaPlaywright({ ...target, clear: true })).rejects.toThrow(
        "clear sync failed",
      );
    } finally {
      stop();
    }

    expect(fixture.setHTTPCredentials).toHaveBeenLastCalledWith(null);
    expect(hasFenceHttpCredentials(fixture.context)).toBe(false);
  });

  it("does not mutate fence credentials when context.setHTTPCredentials fails", async () => {
    const fixture = createContextFixture();
    fixture.setHTTPCredentials.mockRejectedValueOnce(new Error("playwright auth failed"));

    await expect(
      setHttpCredentialsViaPlaywright({
        ...target,
        username: "alice",
        password: "secret",
      }),
    ).rejects.toThrow("playwright auth failed");
    expect(hasFenceHttpCredentials(fixture.context)).toBe(false);
  });

  it("handles mock contexts that do not implement browser()", async () => {
    const fixture = createContextFixture({ includeBrowserMethod: false });

    await setHttpCredentialsViaPlaywright({
      ...target,
      username: "mock-user",
      password: "mock-password",
    });
    expect(fixture.setHTTPCredentials).toHaveBeenCalledWith({
      username: "mock-user",
      password: "mock-password",
    });
    expect(getFenceHttpCredentials(fixture.context)).toStrictEqual({
      username: "mock-user",
      password: "mock-password",
    });

    await setHttpCredentialsViaPlaywright({ ...target, clear: true });
    expect(fixture.setHTTPCredentials).toHaveBeenLastCalledWith(null);
    expect(hasFenceHttpCredentials(fixture.context)).toBe(false);
  });
});
