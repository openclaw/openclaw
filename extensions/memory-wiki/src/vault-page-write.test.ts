import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { FsSafeError, root as fsRoot } from "openclaw/plugin-sdk/security-runtime";
import { describe, expect, it, vi } from "vitest";
import { readWikiPageStat, writeGuardedVaultPage } from "./vault-page-write.js";

type FakeVault = Parameters<typeof writeGuardedVaultPage>[0]["vault"];

function fakeVault(write: () => Promise<void>): {
  vault: FakeVault;
  remove: ReturnType<typeof vi.fn>;
} {
  const remove = vi.fn(async () => {});
  return { vault: { write: vi.fn(write), remove } as unknown as FakeVault, remove };
}

const sourcePageOptions = {
  pagePath: "sources/page.md",
  content: "body",
  pageStat: null,
  pageLabel: "imported source page",
};

async function withHardlinkVault<T>(
  run: (ctx: {
    vault: Awaited<ReturnType<typeof fsRoot>>;
    vaultDir: string;
    pageAbs: string;
    peerAbs: string;
    peer2Abs: string;
    inRootHardlinkAbs: string;
    outsideAbs: string;
    pageStat: NonNullable<Awaited<ReturnType<typeof readWikiPageStat>>>;
  }) => Promise<T>,
): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wiki-page-write-"));
  try {
    const vaultDir = path.join(dir, "vault");
    const pageAbs = path.join(vaultDir, sourcePageOptions.pagePath);
    const peerAbs = path.join(dir, "peer.md");
    const peer2Abs = path.join(dir, "peer2.md");
    const peer3Abs = path.join(dir, "peer3.md");
    const inRootHardlinkAbs = path.join(vaultDir, "sources", "in-root-hl.md");
    const outsideAbs = path.join(dir, "outside.md");
    await fs.mkdir(path.dirname(pageAbs), { recursive: true });
    await fs.writeFile(peerAbs, "peer\n", "utf8");
    await fs.writeFile(peer2Abs, "peer2\n", "utf8");
    await fs.writeFile(peer3Abs, "peer3\n", "utf8");
    await fs.writeFile(outsideAbs, "outside\n", "utf8");
    await fs.link(peerAbs, pageAbs);
    await fs.link(peer3Abs, inRootHardlinkAbs);
    const vault = await fsRoot(vaultDir);
    const pageStat = await readWikiPageStat(vault, sourcePageOptions.pagePath);
    if (!pageStat) {
      throw new Error("expected initial hardlink stat");
    }
    return await run({
      vault,
      vaultDir,
      pageAbs,
      peerAbs,
      peer2Abs,
      inRootHardlinkAbs,
      outsideAbs,
      pageStat,
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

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

  it.each([false, true])(
    "unlinks a hardlink once on write retry (alreadyMissing=%s)",
    async (alreadyMissing) => {
      await withHardlinkVault(async ({ vault, pageAbs, peerAbs, pageStat }) => {
        if (alreadyMissing) {
          await fs.unlink(pageAbs);
        }
        const removeSpy = vi.spyOn(vault, "remove");
        let writeCalls = 0;
        const origWrite = vault.write.bind(vault);
        vi.spyOn(vault, "write").mockImplementation(async (...args) => {
          writeCalls += 1;
          if (writeCalls === 1) {
            throw new FsSafeError("path-mismatch", "path changed during write");
          }
          return origWrite(...args);
        });
        await writeGuardedVaultPage({ vault, ...sourcePageOptions, pageStat });
        expect(removeSpy).toHaveBeenCalledTimes(1);
        expect(writeCalls).toBe(2);
        expect(await fs.readFile(pageAbs, "utf8")).toBe("body");
        expect((await fs.lstat(pageAbs)).nlink).toBe(1);
        expect(await fs.readFile(peerAbs, "utf8")).toBe("peer\n");
      });
    },
  );

  it.each(["before-first-remove", "during-backoff-pre", "during-backoff-post"] as const)(
    "preserves replacement entries %s and reports replacement hardlinks accurately",
    async (phase) => {
      for (const kind of [
        "same",
        "file",
        "dir",
        "hardlink",
        "symlink-outside",
        "symlink-in-root-hardlink",
      ] as const) {
        if (kind === "same" && phase !== "during-backoff-pre") {
          continue;
        }
        await withHardlinkVault(
          async ({
            vault,
            pageAbs,
            peerAbs,
            peer2Abs,
            inRootHardlinkAbs,
            outsideAbs,
            pageStat,
          }) => {
            const swap = async () => {
              if (kind === "same") {
                return;
              }
              await fs.rm(pageAbs, { force: true });
              if (kind === "file") {
                await fs.writeFile(pageAbs, "other\n", "utf8");
              } else if (kind === "dir") {
                await fs.mkdir(pageAbs);
              } else if (kind === "hardlink") {
                await fs.link(peer2Abs, pageAbs);
              } else if (kind === "symlink-outside") {
                await fs.symlink(outsideAbs, pageAbs);
              } else {
                await fs.symlink(inRootHardlinkAbs, pageAbs);
              }
            };
            if (phase === "before-first-remove") {
              await swap();
            } else {
              let removeCalls = 0;
              const origRemove = vault.remove.bind(vault);
              vi.spyOn(vault, "remove").mockImplementation(async (...args) => {
                removeCalls += 1;
                if (removeCalls === 1) {
                  if (phase === "during-backoff-post") {
                    await origRemove(...args);
                  }
                  throw new FsSafeError("path-mismatch", "removal ancestor changed");
                }
                if (removeCalls === 2) {
                  await swap();
                }
                return origRemove(...args);
              });
            }
            let contentAtWriteStart: string | undefined;
            if (kind === "file") {
              const origWrite = vault.write.bind(vault);
              vi.spyOn(vault, "write").mockImplementation(async (...args) => {
                contentAtWriteStart = await fs.readFile(pageAbs, "utf8");
                return origWrite(...args);
              });
            }
            const run = writeGuardedVaultPage({ vault, ...sourcePageOptions, pageStat });
            if (kind === "same" || kind === "file") {
              await expect(run).resolves.toBeUndefined();
              if (kind === "file") {
                expect(contentAtWriteStart).toBe("other\n");
              }
              expect(await fs.readFile(pageAbs, "utf8")).toBe("body");
            } else if (kind === "dir") {
              await expect(run).rejects.toThrow(/\(not-file\): sources\/page\.md/u);
              expect((await fs.lstat(pageAbs)).isDirectory()).toBe(true);
            } else if (kind === "hardlink") {
              await expect(run).rejects.toThrow(
                /Refusing to write imported source page \(hardlink\): sources\/page\.md: destination changed to a hardlinked file; restore the destination as a standalone file before running the import again/u,
              );
              expect((await fs.lstat(pageAbs)).nlink).toBe(2);
              expect(await fs.readFile(pageAbs, "utf8")).toBe("peer2\n");
              expect(await fs.readFile(peer2Abs, "utf8")).toBe("peer2\n");
            } else {
              await expect(run).rejects.toThrow(/through symlink: sources\/page\.md/u);
              expect((await fs.lstat(pageAbs)).isSymbolicLink()).toBe(true);
            }
            expect(await fs.readFile(peerAbs, "utf8")).toBe("peer\n");
          },
        );
      }
    },
  );

  it("refuses hardlink removal through an in-root symlinked parent and keeps symlink refusal on write retry", async () => {
    await withHardlinkVault(
      async ({ vault, vaultDir, pageAbs, peerAbs, inRootHardlinkAbs, pageStat }) => {
        const realDir = path.join(vaultDir, "real-dir");
        const aliasDir = path.join(vaultDir, "alias-dir");
        const targetInReal = path.join(realDir, "page.md");
        await fs.mkdir(realDir, { recursive: true });
        await fs.link(peerAbs, targetInReal);
        await fs.symlink(realDir, aliasDir);
        const realStat = await readWikiPageStat(vault, "real-dir/page.md");
        expect(realStat?.nlink).toBe(3);
        await expect(
          writeGuardedVaultPage({
            vault,
            ...sourcePageOptions,
            pagePath: "alias-dir/page.md",
            pageStat: realStat,
          }),
        ).rejects.toThrow(/through symlink: alias-dir\/page\.md/u);
        expect((await fs.lstat(targetInReal)).nlink).toBe(3);

        let writeCalls = 0;
        const origWrite = vault.write.bind(vault);
        vi.spyOn(vault, "write").mockImplementation(async (...args) => {
          writeCalls += 1;
          if (writeCalls === 1) {
            await fs.symlink(inRootHardlinkAbs, pageAbs);
            throw new FsSafeError("path-mismatch", "path changed during write");
          }
          return origWrite(...args);
        });
        await expect(
          writeGuardedVaultPage({ vault, ...sourcePageOptions, pageStat }),
        ).rejects.toThrow(/through symlink: sources\/page\.md/u);
        expect((await fs.lstat(pageAbs)).isSymbolicLink()).toBe(true);
      },
    );
  });
});
