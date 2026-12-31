import fs from "node:fs/promises";
import path from "node:path";
import JSZip from "jszip";
import { describe, expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { createTestCheckpoint } from "../agents/entered-gate.test-support.js";
import { withTestDir } from "../test-helpers/temp-dir.js";
import { resolveExistingInstallPath, withExtractedArchiveRoot } from "./install-flow.js";

describe("resolveExistingInstallPath", () => {
  it("returns a path-not-found error for missing paths", async () => {
    await withTestDir({ prefix: "openclaw-install-flow-" }, async (fixtureRoot) => {
      const missing = path.join(fixtureRoot, "missing.tgz");

      const result = await resolveExistingInstallPath(missing);

      expect(result).toEqual({
        ok: false,
        error: `path not found: ${missing}`,
      });
    });
  });
});

describe("withExtractedArchiveRoot", () => {
  it.for([
    { workTimeoutMs: null, timeoutMs: 1, succeeds: true },
    { workTimeoutMs: undefined, timeoutMs: 1, succeeds: false },
    { workTimeoutMs: 1, timeoutMs: 1000, succeeds: false },
  ])(
    "honors work deadline $workTimeoutMs while settling slow extraction",
    async ({ workTimeoutMs, timeoutMs, succeeds }, { signal }) => {
      await withTestDir({ prefix: "openclaw-install-flow-" }, async (fixtureRoot) => {
        const archivePath = path.join(fixtureRoot, "slow.zip");
        const zip = new JSZip();
        zip.file("package/data.txt", "complete");
        await fs.writeFile(archivePath, await zip.generateAsync({ type: "nodebuffer" }));
        const onExtracted = vi.fn(async (rootDir: string) => ({
          ok: true as const,
          content: await fs.readFile(path.join(rootDir, "data.txt"), "utf8"),
        }));
        const originalOpen = fs.open;
        const opening = createTestCheckpoint();
        const release = createDeferred();
        let workspace = "";
        const originalMkdir = fs.mkdir;
        using _ = vi.spyOn(fs, "mkdir").mockImplementation(async (...args) => {
          if (path.basename(String(args[0])) === "extract") {
            workspace = path.dirname(String(args[0]));
          }
          return await originalMkdir(...args);
        });
        let gated = false;
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
        const openSpy = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
          if (!gated && String(args[0]).endsWith(`${path.sep}data.txt`)) {
            gated = true;
            opening.resolve();
            await release.promise;
          }
          return await originalOpen(...args);
        });
        let settled = false;
        const extracting = withExtractedArchiveRoot({
          archivePath,
          tempDirPrefix: "openclaw-install-flow-",
          timeoutMs,
          workTimeoutMs,
          onExtracted,
        }).finally(() => {
          settled = true;
        });
        try {
          await opening.waitBefore(extracting, "extraction never reached open", signal);
          await vi.advanceTimersByTimeAsync(50);
          expect(settled).toBe(false);
          expect(onExtracted).not.toHaveBeenCalled();
          expect(workspace).not.toBe("");
          expect((await fs.stat(workspace)).isDirectory()).toBe(true);
          release.resolve();
          const result = await withinTest(extracting, signal);
          if (succeeds) {
            expect(result).toEqual({ ok: true, content: "complete" });
            expect(onExtracted).toHaveBeenCalledOnce();
          } else {
            expect(result).toEqual({ ok: false, error: expect.stringContaining("timed out") });
            expect(onExtracted).not.toHaveBeenCalled();
          }
          await expect(fs.stat(workspace)).rejects.toMatchObject({ code: "ENOENT" });
        } finally {
          release.resolve();
          try {
            await extracting;
          } finally {
            openSpy.mockRestore();
            vi.useRealTimers();
          }
        }
      });
    },
  );

  it("applies optional extraction limits before the callback and leaves installer defaults unchanged", async () => {
    await withTestDir({ prefix: "openclaw-install-flow-" }, async (fixtureRoot) => {
      const archivePath = path.join(fixtureRoot, "plugin.zip");
      const zip = new JSZip();
      const bytes = Buffer.alloc(32, 97);
      zip.file("package/data.bin", bytes);
      await fs.writeFile(archivePath, await zip.generateAsync({ type: "nodebuffer" }));
      const onExtracted = vi.fn(async (rootDir: string) => ({
        ok: true as const,
        bytes: await fs.readFile(path.join(rootDir, "data.bin")),
      }));
      const params = {
        archivePath,
        tempDirPrefix: "openclaw-install-flow-",
        timeoutMs: 1000,
        onExtracted,
      };
      await expect(
        withExtractedArchiveRoot({ ...params, limits: { maxEntryBytes: bytes.length - 1 } }),
      ).resolves.toEqual({
        ok: false,
        error:
          "failed to extract archive: ArchiveLimitError: archive entry extracted size exceeds limit",
      });
      expect(onExtracted).not.toHaveBeenCalled();
      await expect(withExtractedArchiveRoot(params)).resolves.toEqual({ ok: true, bytes });
      expect(onExtracted).toHaveBeenCalledOnce();
    });
  });

  it("extracts archive and passes root directory to callback", async () => {
    await withTestDir({ prefix: "openclaw-install-flow-" }, async (fixtureRoot) => {
      const archivePath = path.join(fixtureRoot, "plugin.zip");
      const zip = new JSZip();
      zip.file("package.json", '{"name":"example-plugin"}');
      zip.file("assets/note.txt", "asset");
      await fs.writeFile(archivePath, await zip.generateAsync({ type: "nodebuffer" }));
      let workspace = "";
      const onExtracted = vi.fn(async (rootDir: string) => {
        workspace = path.dirname(rootDir);
        expect(path.basename(workspace)).toMatch(/^openclaw-plugin-/);
        return {
          ok: true as const,
          manifest: await fs.readFile(path.join(rootDir, "package.json"), "utf8"),
        };
      });
      let extractionSyncs = 0;
      const originalOpen = fs.open;
      const openSpy = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
        const handle = await originalOpen(...args);
        if (String(args[0]).includes(`${path.sep}extract${path.sep}`)) {
          const sync = handle.sync.bind(handle);
          handle.sync = async () => {
            extractionSyncs++;
            await sync();
          };
        }
        return handle;
      });
      try {
        await expect(
          withExtractedArchiveRoot({
            archivePath,
            tempDirPrefix: "openclaw-plugin-",
            timeoutMs: 1000,
            rootMarkers: ["package.json"],
            onExtracted,
          }),
        ).resolves.toEqual({ ok: true, manifest: '{"name":"example-plugin"}' });
      } finally {
        openSpy.mockRestore();
      }
      expect(extractionSyncs).toBe(0);
      expect(onExtracted).toHaveBeenCalledOnce();
      await expect(fs.stat(workspace)).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  it("ignores the macOS __MACOSX metadata folder when selecting a wrapped package root", async () => {
    await withTestDir({ prefix: "openclaw-install-flow-" }, async (fixtureRoot) => {
      const archivePath = path.join(fixtureRoot, "review-kit.zip");
      const zip = new JSZip();
      zip.file("review-kit/.claude-plugin/plugin.json", '{"name":"review-kit"}');
      zip.file("review-kit/commands/triage.md", "Triage the issue.");
      zip.file("__MACOSX/review-kit/commands/._triage.md", "resource fork");
      await fs.writeFile(archivePath, await zip.generateAsync({ type: "nodebuffer" }));
      const result = await withExtractedArchiveRoot({
        archivePath,
        tempDirPrefix: "openclaw-plugin-",
        timeoutMs: 1000,
        rootMarkers: [".claude-plugin/plugin.json"],
        onExtracted: async (rootDir) => ({
          ok: true as const,
          rootName: path.basename(rootDir),
          extracted: (await fs.readdir(path.dirname(rootDir))).toSorted(),
        }),
      });
      expect(result).toEqual({ ok: true, rootName: "review-kit", extracted: ["review-kit"] });
    });
  });

  it("returns extract failure when extraction throws", async () => {
    await withTestDir({ prefix: "openclaw-install-flow-" }, async (fixtureRoot) => {
      const archivePath = path.join(fixtureRoot, "plugin.txt");
      await fs.writeFile(archivePath, "not an archive");
      const onExtracted = vi.fn(async () => ({ ok: true as const }));
      await expect(
        withExtractedArchiveRoot({
          archivePath,
          tempDirPrefix: "openclaw-plugin-",
          timeoutMs: 1000,
          onExtracted,
        }),
      ).resolves.toEqual({
        ok: false,
        error: `failed to extract archive: Error: unsupported archive: ${archivePath}`,
      });
      expect(onExtracted).not.toHaveBeenCalled();
    });
  });

  it("verifies the full extracted tree before selecting a package root or running install work", async () => {
    await withTestDir({ prefix: "openclaw-install-flow-" }, async (fixtureRoot) => {
      const archivePath = path.join(fixtureRoot, "plugin.zip");
      const zip = new JSZip();
      zip.file("package/package.json", '{"name":"example-plugin"}');
      zip.file("unexpected.txt", "outside the selected package");
      zip.file("__MACOSX/package/._package.json", "resource fork");
      await fs.writeFile(archivePath, await zip.generateAsync({ type: "nodebuffer" }));
      const failure = { ok: false as const, error: "unexpected archive file", code: "integrity" };
      const onExtracted = vi.fn(async () => ({ ok: true as const }));
      let extractionRoot = "";
      const result = await withExtractedArchiveRoot({
        archivePath,
        tempDirPrefix: "openclaw-install-flow-",
        timeoutMs: 1000,
        rootMarkers: ["package.json"],
        verification: {
          limits: {},
          onExtractionError: () => failure,
          verify: async (extractDir) => {
            extractionRoot = extractDir;
            expect(await fs.readFile(path.join(extractDir, "unexpected.txt"), "utf8")).toBe(
              "outside the selected package",
            );
            expect(
              await fs.readFile(path.join(extractDir, "__MACOSX/package/._package.json"), "utf8"),
            ).toBe("resource fork");
            return failure;
          },
        },
        onExtracted,
      });
      expect(result).toBe(failure);
      expect(onExtracted).not.toHaveBeenCalled();
      await expect(fs.stat(extractionRoot)).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  it("returns root-resolution failure when archive layout is invalid", async () => {
    await withTestDir({ prefix: "openclaw-install-flow-" }, async (fixtureRoot) => {
      const archivePath = path.join(fixtureRoot, "plugin.zip");
      const zip = new JSZip();
      zip.file("note.txt", "no package directory or marker");
      await fs.writeFile(archivePath, await zip.generateAsync({ type: "nodebuffer" }));
      const onExtracted = vi.fn(async () => ({ ok: true as const }));
      await expect(
        withExtractedArchiveRoot({
          archivePath,
          tempDirPrefix: "openclaw-plugin-",
          timeoutMs: 1000,
          onExtracted,
        }),
      ).resolves.toEqual({ ok: false, error: "Error: unexpected archive layout (dirs: )" });
      expect(onExtracted).not.toHaveBeenCalled();
    });
  });
});
