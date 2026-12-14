import { beforeEach, expect, it, vi } from "vitest";
import { readUpdateChannelContext, reconcileUpdateChannelIdentity } from "./channel-context.js";

const kind = vi.hoisted(() => vi.fn());
const observe = vi.hoisted(() => vi.fn());
vi.mock("../infra/update-check.js", async (original) => ({
  ...(await original<typeof import("../infra/update-check.js")>()),
  resolveUpdateInstallKind: kind,
}));
vi.mock("./installation-identity.js", async (original) => ({
  ...(await original<typeof import("./installation-identity.js")>()),
  readGitUpdateInstallation: observe,
}));
vi.mock("../version.js", async (original) => ({
  ...(await original<typeof import("../version.js")>()),
  VERSION: "2026.12.1",
}));
beforeEach(() => {
  kind.mockReset().mockResolvedValue("git");
  observe.mockReset().mockResolvedValue(undefined);
});

it.each(["2026.12.2-beta.1", null])(
  "uses the serving root and its %s version without replacing admission",
  async (version) => {
    const installation = { root: "/serving", version };
    observe.mockResolvedValue(installation);
    expect(
      await readUpdateChannelContext({
        root: "/invoking",
        admittedInstallKind: "git",
        timeoutMs: 1000,
      }),
    ).toEqual({ installKind: "git", installation, root: "/serving", currentVersion: version });
    expect(kind).toHaveBeenCalledExactlyOnceWith(
      "/invoking",
      expect.objectContaining({ timeoutMs: expect.any(Number), signal: expect.any(AbortSignal) }),
    );
    expect(kind.mock.calls[0]?.[1].timeoutMs).toBeGreaterThan(0);
    expect(kind.mock.calls[0]?.[1].timeoutMs).toBeLessThanOrEqual(1000);
    expect(observe).toHaveBeenCalledExactlyOnceWith(
      "/invoking",
      undefined,
      expect.any(Function),
      expect.any(AbortSignal),
    );
  },
);

it("preserves an explicitly unknown captured fallback", async () => {
  expect(
    await readUpdateChannelContext({
      root: "/invoking",
      fallback: { root: "/captured", version: null },
    }),
  ).toMatchObject({ root: "/captured", currentVersion: null });
});

it.each(["package", "unknown", "host", "immutable"])(
  "refuses admitted Git changing to %s before observation",
  async (changed) => {
    kind.mockResolvedValue(changed);
    await expect(
      readUpdateChannelContext({ root: "/invoking", admittedInstallKind: "git" }),
    ).rejects.toMatchObject({ reason: "installation-mismatch" });
    expect(observe).not.toHaveBeenCalled();
  },
);

it("does not observe a package installation through the Git owner", async () => {
  kind.mockResolvedValue("package");
  expect(
    await readUpdateChannelContext({ root: "/invoking", admittedInstallKind: "package" }),
  ).toMatchObject({ root: "/invoking", currentVersion: "2026.12.1" });
  expect(kind).toHaveBeenCalledOnce();
  expect(observe).not.toHaveBeenCalled();
});

it("shares the check budget between classification and serving observation", async () => {
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  kind.mockImplementationOnce(async () => {
    now = 400;
    return "git";
  });
  observe.mockImplementationOnce(async (_root, _env, remainingMs: () => number) => {
    expect(remainingMs()).toBe(600);
    now = 1001;
    return undefined;
  });
  try {
    await expect(readUpdateChannelContext({ root: "/invoking", timeoutMs: 1000 })).rejects.toThrow(
      "inspection timed out",
    );
  } finally {
    vi.restoreAllMocks();
  }
});

it.each(["package", "unknown", "host", "immutable", "missing Git"] as const)(
  "keeps a captured Git context unavailable after fresh %s identity",
  (freshKind) => {
    const result = reconcileUpdateChannelIdentity(
      { installKind: "git" },
      { installKind: freshKind === "missing Git" ? "git" : freshKind },
    );
    expect(result.error).toBeTruthy();
    expect(result.identity).toMatchObject({
      installKind: "git",
      git: { branch: null, tag: null, error: result.error },
    });
  },
);

it("retains a known Git identity through later diagnostics", () => {
  const identity = {
    installKind: "git" as const,
    git: { branch: "HEAD", tag: null, identityKnown: true as const, error: "later read failed" },
  };
  expect(reconcileUpdateChannelIdentity({ installKind: "git" }, identity)).toEqual({ identity });
  expect(
    reconcileUpdateChannelIdentity({ installKind: "package" }, { installKind: "package" }),
  ).toEqual({ identity: { installKind: "package" } });
});

it("aborts in-flight serving probes at the shared absolute check deadline", async () => {
  vi.useFakeTimers();
  const entered = Promise.withResolvers<void>();
  observe.mockImplementationOnce(async (_root, _env, _remainingMs, signal: AbortSignal) => {
    entered.resolve();
    return new Promise((_resolve, reject) => {
      signal.addEventListener(
        "abort",
        () =>
          reject(new Error("Update installation inspection timed out.", { cause: signal.reason })),
        { once: true },
      );
    });
  });
  try {
    const pending = readUpdateChannelContext({ root: "/invoking", timeoutMs: 1000 });
    const rejected = expect(pending).rejects.toThrow("inspection timed out");
    await entered.promise;
    await vi.advanceTimersByTimeAsync(1001);
    await rejected;
  } finally {
    vi.useRealTimers();
  }
});
