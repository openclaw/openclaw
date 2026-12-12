import { beforeEach, expect, it, vi } from "vitest";
import { readUpdateChannelContext } from "./channel-context.js";

const kind = vi.hoisted(() => vi.fn());
const observe = vi.hoisted(() => vi.fn());
vi.mock("../infra/update-check.js", async (original) => ({
  ...(await original<typeof import("../infra/update-check.js")>()),
  resolveUpdateInstallKind: kind,
}));
vi.mock("./installation-identity.js", () => ({ readGitUpdateInstallation: observe }));
vi.mock("../version.js", () => ({ VERSION: "2026.12.1" }));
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
    expect(kind).toHaveBeenCalledExactlyOnceWith("/invoking", { timeoutMs: 1000 });
    expect(observe).toHaveBeenCalledExactlyOnceWith("/invoking", undefined);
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
