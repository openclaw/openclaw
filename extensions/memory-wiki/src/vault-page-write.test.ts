import { FsSafeError } from "openclaw/plugin-sdk/security-runtime";
import { describe, expect, it, vi } from "vitest";
import { writeGuardedVaultPage } from "./vault-page-write.js";

type FakeVault = Parameters<typeof writeGuardedVaultPage>[0]["vault"];
type PageStat = Parameters<typeof writeGuardedVaultPage>[0]["pageStat"];

function fakeVault(write: () => Promise<void>): {
  vault: FakeVault;
  remove: ReturnType<typeof vi.fn>;
  stat: ReturnType<typeof vi.fn<() => Promise<PageStat>>>;
} {
  const remove = vi.fn(async () => {});
  const stat = vi.fn<() => Promise<PageStat>>(async () => null);
  return { vault: { write: vi.fn(write), remove, stat } as unknown as FakeVault, remove, stat };
}

const sourcePageOptions = {
  pagePath: "sources/page.md",
  content: "body",
  pageStat: null,
  pageLabel: "imported source page",
};

const hardlinkStat = (patch: Partial<NonNullable<PageStat>> = {}): NonNullable<PageStat> => ({
  dev: 1,
  gid: 0,
  ino: 1,
  isDirectory: false,
  isFile: true,
  isSymbolicLink: false,
  mode: 0o100644,
  mtimeMs: 0,
  nlink: 2,
  size: 4,
  uid: 0,
  ...patch,
});

describe("writeGuardedVaultPage", () => {
  it("recovers from a transient concurrent-rewrite path-mismatch by retrying", async () => {
    let attempts = 0;
    const { vault } = fakeVault(async () => {
      attempts += 1;
      if (attempts < 3) {
        throw new FsSafeError("path-mismatch", "unable to resolve opened file path");
      }
    });

    await expect(writeGuardedVaultPage({ vault, ...sourcePageOptions })).resolves.toBeUndefined();
    expect(attempts).toBe(3);
  });

  it("rethrows a labeled error when the path-mismatch persists across attempts", async () => {
    const { vault } = fakeVault(async () => {
      throw new FsSafeError("path-mismatch", "unable to resolve opened file path");
    });

    await expect(writeGuardedVaultPage({ vault, ...sourcePageOptions })).rejects.toThrow(
      /Refusing to write imported source page \(path-mismatch\): sources\/page\.md/u,
    );
  });

  it("does not retry persistent non-race guard failures and keeps fatal wording", async () => {
    const { vault } = fakeVault(async () => {
      throw new FsSafeError("not-file", "target is not a regular file");
    });

    await expect(
      writeGuardedVaultPage({
        vault,
        ...sourcePageOptions,
        pagePath: "concepts/page.md",
        pageLabel: "OKF concept page",
      }),
    ).rejects.toThrow(/Refusing to write OKF concept page \(not-file\): concepts\/page\.md/u);
    expect((vault as unknown as { write: ReturnType<typeof vi.fn> }).write).toHaveBeenCalledTimes(
      1,
    );
  });

  it("maps symlink and path-alias swaps to the symlink wording without retrying", async () => {
    const { vault } = fakeVault(async () => {
      throw new FsSafeError("symlink", "page resolved through a symlink");
    });

    await expect(writeGuardedVaultPage({ vault, ...sourcePageOptions })).rejects.toThrow(
      /Refusing to write imported source page through symlink: sources\/page\.md/u,
    );
    expect((vault as unknown as { write: ReturnType<typeof vi.fn> }).write).toHaveBeenCalledTimes(
      1,
    );
  });

  const race = new FsSafeError("path-mismatch", "removal ancestor changed");
  const dirStat = hardlinkStat({ isFile: false, isDirectory: true, ino: 3 });
  it.each([false, true])("unlinks hardlink once on write retry (%s)", async (alreadyMissing) => {
    const write = vi.fn(async () => {}).mockRejectedValueOnce(race);
    const { vault, remove } = fakeVault(write);
    remove.mockRejectedValue(new FsSafeError("not-found", "file not found"));
    if (!alreadyMissing) {
      remove.mockResolvedValueOnce(undefined);
    }
    await writeGuardedVaultPage({ vault, ...sourcePageOptions, pageStat: hardlinkStat() });
    expect(remove.mock.calls).toEqual([
      ["sources/page.md", { mutationSymlinks: "follow-parents-within-root" }],
    ]);
    expect(write).toHaveBeenCalledTimes(2);
  });
  it.each<[string, FsSafeError, PageStat, number, number, FsSafeError?]>([
    ["same hardlink", race, hardlinkStat(), 2, 1],
    ["regular file", race, hardlinkStat({ ino: 2, nlink: 1 }), 1, 1],
    ["directory", race, dirStat, 1, 1, new FsSafeError("not-file", "dir")],
    ["new hardlink", race, hardlinkStat({ ino: 4 }), 1, 1, new FsSafeError("hardlink", "link")],
    ["symlink", new FsSafeError("symlink", "final symlink"), null, 1, 0],
  ])("handles remove %s", async (_, rmErr, nextStat, removes, writes, writeErr) => {
    const write = vi.fn(writeErr ? () => Promise.reject(writeErr) : async () => {});
    const { vault, remove, stat } = fakeVault(write);
    remove.mockRejectedValueOnce(rmErr);
    stat.mockResolvedValueOnce(nextStat);
    const run = writeGuardedVaultPage({ vault, ...sourcePageOptions, pageStat: hardlinkStat() });
    const tag = rmErr.code === "symlink" ? "through symlink" : writeErr && `(${writeErr.code})`;
    await (tag ? expect(run).rejects.toThrow(`${tag}: sources/page.md`) : run);
    expect([remove.mock.calls.length, write.mock.calls.length]).toEqual([removes, writes]);
  });
});
