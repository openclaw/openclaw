import { expect, it } from "vitest";
import {
  channelToNpmTag,
  getGitTargetChannel,
  isStableTag,
  normalizeUpdateChannel,
  resolveEffectiveUpdateChannel,
  resolveRegistryUpdateChannel,
  resolveUpdateChannelDisplay,
  type UpdateChannel,
} from "./update-channels.js";

it("classifies numbered stable corrections", () => {
  expect(isStableTag("v2026.6.32-1")).toBe(true);
});

it("normalizes an absent channel", () => {
  expect(normalizeUpdateChannel(undefined)).toBe(null);
});

it.each([
  ["stable", "latest"],
  ["dev", "dev"],
] satisfies Array<[UpdateChannel, string]>)("maps %s to %s", (channel, expected) => {
  expect(channelToNpmTag(channel)).toBe(expected);
});

it.each([
  [{ currentVersion: "2026.5.2-beta.1", installKind: "immutable" }, "dev", "default"],
  [{ currentVersion: "2026.6.33", installKind: "package" }, "extended-stable", "installed-version"],
  [{ installKind: "git", git: { tag: "v2026.6.33" } }, "extended-stable", "git-tag"],
  [{ installKind: "git", git: { tag: "v2026.5.25-alpha.1" } }, "dev", "git-tag"],
] satisfies Array<[Parameters<typeof resolveEffectiveUpdateChannel>[0], UpdateChannel, string]>)(
  "resolves effective channel for %j",
  (params, channel, source) => {
    expect(resolveEffectiveUpdateChannel(params)).toEqual({ channel, source });
  },
);

it.each([
  [{ installKind: "git", gitTag: "v2026.2.24" }, "stable (v2026.2.24)"],
  [{ currentVersion: "2026.5.2-beta.1", installKind: "package" }, "beta (installed version)"],
  [
    { configChannel: "stable", currentVersion: "2026.5.2-beta.1", installKind: "package" },
    { channel: "stable", source: "config", label: "stable (config)" },
  ],
  [
    { installKind: "git", gitBranch: "feature/test" },
    { channel: "dev", source: "git-branch", label: "dev (feature/test)" },
  ],
  [
    { installKind: "git", gitTag: "v2026.2.24-beta.1", gitBranch: "feature/test" },
    { channel: "beta", source: "git-tag", label: "beta (v2026.2.24-beta.1)" },
  ],
  [{ installKind: "package" }, { channel: "stable", source: "default", label: "stable (default)" }],
] satisfies Array<
  [
    Parameters<typeof resolveUpdateChannelDisplay>[0],
    string | ReturnType<typeof resolveUpdateChannelDisplay>,
  ]
>)("resolves display metadata for %j", (params, expected) => {
  const actual = resolveUpdateChannelDisplay(params);
  if (typeof expected === "string") {
    expect(actual.label).toBe(expected);
  } else {
    expect(actual).toEqual(expected);
  }
});

it.each([
  [{ currentVersion: "2026.6.33" }, "stable"],
  [{ configChannel: "stable", currentVersion: "2026.5.2-beta.1" }, "beta"],
] satisfies Array<[Parameters<typeof resolveRegistryUpdateChannel>[0], UpdateChannel]>)(
  "resolves registry channel for %j",
  (params, expected) => {
    expect(resolveRegistryUpdateChannel(params)).toBe(expected);
  },
);

it("refuses failed Git inference without discarding stronger channel facts", () => {
  const git = { tag: null, branch: null, error: "incomplete Git response" };
  expect(() => resolveEffectiveUpdateChannel({ installKind: "git", git })).toThrow(
    "incomplete Git response",
  );
  for (const configChannel of ["stable", "dev"] as const) {
    expect(resolveEffectiveUpdateChannel({ installKind: "git", git, configChannel })).toEqual({
      channel: configChannel,
      source: "config",
    });
  }
  expect(
    resolveEffectiveUpdateChannel({ installKind: "git", git, currentVersion: "2026.12.1-beta.1" }),
  ).toEqual({ channel: "beta", source: "installed-version" });
  expect(resolveEffectiveUpdateChannel({ installKind: "immutable", git })).toEqual({
    channel: "dev",
    source: "default",
  });
  for (const branch of [null, "HEAD", "main"]) {
    expect(
      resolveEffectiveUpdateChannel({ installKind: "git", git: { tag: null, branch } }).channel,
    ).toBe("dev");
  }
});

it("shows failed Git inference as unknown without breaking informational status", () => {
  expect(
    resolveUpdateChannelDisplay({ installKind: "git", gitError: "Git inspection failed" }),
  ).toEqual({
    channel: null,
    source: "unknown",
    label: expect.stringContaining("Git inspection failed"),
  });
  expect(
    resolveUpdateChannelDisplay({
      installKind: "git",
      gitError: "Git inspection failed",
      configChannel: "stable",
    }).channel,
  ).toBe("stable");
});

it.each([
  [{}, undefined],
  [{ sha: "a".repeat(40) }, "dev"],
  [{ tag: "v2026.12.1" }, "stable"],
] as const)("uses the acquisition mode of an admitted Git target %j", (target, expected) => {
  expect(getGitTargetChannel(target)).toBe(expected);
});

it.each([
  [{ sha: "a".repeat(40) }, "dev"],
  [{ tag: "v2026.12.1" }, "stable"],
] as const)("retains beta policy before admitted pin acquisition %j", (gitTarget, channel) => {
  const params = { installKind: "git" as const, git: { error: "unavailable" }, gitTarget };
  expect(resolveEffectiveUpdateChannel(params)).toEqual({ channel, source: "target" });
  expect(resolveEffectiveUpdateChannel({ ...params, currentVersion: "2026.12.1-beta.1" })).toEqual({
    channel: "beta",
    source: "installed-version",
  });
  expect(resolveEffectiveUpdateChannel({ ...params, configChannel: "stable" })).toEqual({
    channel: "stable",
    source: "config",
  });
});

it.each([
  {
    git: { tag: "v2026.12.1", branch: "HEAD" },
    gitTarget: { sha: "a".repeat(40) },
    channel: "stable",
    source: "git-tag",
  },
  {
    git: { tag: null, branch: "main" },
    gitTarget: { tag: "v2026.12.1" },
    channel: "dev",
    source: "git-branch",
  },
])(
  "preserves valid checkout policy for explicit targets ($source)",
  ({ git, gitTarget, channel, source }) => {
    expect(resolveEffectiveUpdateChannel({ installKind: "git", git, gitTarget })).toEqual({
      channel,
      source,
    });
  },
);

it("keeps known identity separate from a later inspection failure", () => {
  const git = {
    tag: "v2026.12.1",
    branch: "HEAD",
    identityKnown: true as const,
    error: "freshness unavailable",
  };
  expect(resolveEffectiveUpdateChannel({ installKind: "git", git })).toEqual({
    channel: "stable",
    source: "git-tag",
  });
  expect(
    resolveUpdateChannelDisplay({
      installKind: "git",
      gitTag: git.tag,
      gitBranch: git.branch,
      gitIdentityKnown: git.identityKnown,
      gitError: git.error,
    }).channel,
  ).toBe("stable");
});

it("keeps failed unknown discovery informational without inventing channel authority", () => {
  const failed = { installKind: "unknown" as const, installError: "classification timed out" };
  expect(resolveUpdateChannelDisplay(failed)).toMatchObject({
    channel: null,
    source: "unknown",
    label: expect.stringContaining(failed.installError),
  });
  expect(resolveUpdateChannelDisplay({ ...failed, configChannel: "stable" })).toMatchObject({
    channel: "stable",
    source: "config",
  });
  expect(
    resolveUpdateChannelDisplay({ ...failed, currentVersion: "2026.12.1-beta.1" }),
  ).toMatchObject({ channel: "beta", source: "installed-version" });
  expect(resolveUpdateChannelDisplay({ installKind: "unknown" })).toMatchObject({
    channel: "stable",
    source: "default",
  });
  expect(
    resolveUpdateChannelDisplay({
      ...failed,
      installKind: "git",
      gitTag: "v2026.12.1",
      gitIdentityKnown: true,
    }),
  ).toMatchObject({ channel: "stable", source: "git-tag" });
});
