import { describe, expect, it } from "vitest";
import { normalizeCompatibilityConfig } from "./doctor-contract.js";

describe("matrix doctor streaming alias migration", () => {
  function normalizeMatrixEntry(entry: Record<string, unknown>) {
    return normalizeCompatibilityConfig({ cfg: { channels: { matrix: entry } } as never });
  }

  function matrixEntryOf(result: { config: unknown }): Record<string, unknown> {
    const channels = (result.config as { channels?: Record<string, unknown> }).channels;
    return channels?.matrix as Record<string, unknown>;
  }

  it("migrates boolean streaming plus flat delivery keys into the nested shape", () => {
    const result = normalizeMatrixEntry({
      streaming: true,
      blockStreaming: true,
      chunkMode: "newline",
    });
    expect(matrixEntryOf(result).streaming).toEqual({
      mode: "partial",
      chunkMode: "newline",
      block: { enabled: true },
    });
    const matrix = matrixEntryOf(result);
    expect(matrix.blockStreaming).toBeUndefined();
    expect(matrix.chunkMode).toBeUndefined();
  });

  it("seeds root FLAT delivery keys into accounts that already had a streaming value", () => {
    const result = normalizeMatrixEntry({
      blockStreaming: true,
      accounts: {
        work: { streaming: { mode: "quiet" } },
      },
    });
    const accounts = matrixEntryOf(result).accounts as Record<string, Record<string, unknown>>;
    expect(accounts.work?.streaming).toEqual({ mode: "quiet", block: { enabled: true } });
  });

  it("strips junk streamMode keys instead of treating them as mode intent", () => {
    const result = normalizeMatrixEntry({
      streaming: "quiet",
      accounts: {
        work: { streamMode: "partial" },
      },
    });
    const matrix = matrixEntryOf(result);
    expect(matrix.streaming).toEqual({ mode: "quiet" });
    const accounts = matrix.accounts as Record<string, Record<string, unknown>>;
    expect(accounts.work?.streamMode).toBeUndefined();
    expect(accounts.work?.streaming).toBeUndefined();
  });
});

describe("matrix doctor text dm.allowFrom", () => {
  const dm = (allowFrom: unknown) => ({ policy: "open", allowFrom });
  const repair = (allowFrom: unknown) =>
    normalizeCompatibilityConfig({
      cfg: {
        channels: { matrix: { dm: dm(allowFrom), accounts: { bot2: { dm: dm(allowFrom) } } } },
      },
    } as never);

  it("turns one user ID into a list on every account", () => {
    const result = repair(" @alice:example.org ");
    const list = dm(["@alice:example.org"]);
    expect(result.config.channels?.matrix).toEqual({ dm: list, accounts: { bot2: { dm: list } } });
    expect(result.changes).toHaveLength(2);
    expect(repair(["@alice:example.org"]).changes).toEqual([]);
  });

  it.each(["@alice:example.org,@bob:example.org", " @alice:example.org  @bob:example.org, "])(
    "splits several user IDs into a list on every account: %j",
    (text) => {
      const result = repair(text);
      const list = dm(["@alice:example.org", "@bob:example.org"]);
      expect(result.config.channels?.matrix).toEqual({
        dm: list,
        accounts: { bot2: { dm: list } },
      });
      expect(result.warnings).toBeUndefined();
      expect(result.incomplete).toBeUndefined();
    },
  );

  it.each([
    "@alice:example.org,bob",
    "alice",
    "   ",
    "@alice:example.org/path",
    "@alice:example.org:badport",
    222,
  ])("names any other single value: %j", (text) => {
    const result = repair(text);
    expect(result.config.channels?.matrix).toEqual({
      dm: dm(text),
      accounts: { bot2: { dm: dm(text) } },
    });
    expect(result.changes).toEqual([]);
    expect(result.incomplete).toBe(true);
    expect(result.warnings).toEqual([
      expect.stringContaining("channels.matrix.dm.allowFrom"),
      expect.stringContaining("channels.matrix.accounts.bot2.dm.allowFrom"),
    ]);
  });

  it.each([
    ["open", undefined],
    ["allowlist", [expect.stringContaining("channels.matrix.dm.allowFrom")]],
  ])("names a text wildcard only when it stays text: %s", (policy, warnings) => {
    const cfg = { channels: { matrix: { dm: { policy, allowFrom: "*" } } } } as never;
    const result = normalizeCompatibilityConfig({ cfg });
    expect(result.config).toBe(cfg);
    expect(result.warnings).toEqual(warnings);
  });
});
