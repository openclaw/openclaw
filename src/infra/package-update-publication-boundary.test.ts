import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import { withUpdateCommandExecutor } from "../cli/update-cli/update-command-executor.js";
import {
  CommandProcessCleanupError,
  hasCommandProcessCleanupError,
} from "../process/exec-result.js";
import * as nodeSqlite from "./node-sqlite.js";
import {
  openPackageActivationJournal,
  packageActivationIdentity,
  resolvePackageActivationAnchor,
  resolvePackageActivationControl,
  resolvePackageActivationJournalPath,
} from "./package-update-activation-journal.js";
import {
  assertNoPendingPackageActivation,
  runPackageActivationRecovery,
  settlePendingPackageActivation,
} from "./package-update-activation.js";
import * as packageFilesystem from "./package-update-filesystem.js";
import { interceptPackageFileHashes } from "./package-update-integrity-hasher.test-support.js";
import { createPublicationOwner } from "./package-update-publication-owner.js";
import * as publicationCopy from "./package-update-publication-tree.js";
import {
  createPublicationTestFixture,
  publicationActivation,
  readPublicationManifest as manifest,
  readPublicationText as read,
  runPublicationSwap,
  withPublicationFence,
} from "./package-update-publication.test-support.js";
import { createNpmTarget, writePackageRoot } from "./package-update-steps.test-support.js";
import { refusePathExchange } from "./package-update-swap.assertions.test-support.js";
import { swapStagedPackageInstall } from "./package-update-swap.js";
import * as pathExchange from "./path-exchange.js";
import * as snapshot from "./sqlite-snapshot.js";
import { resolveUpdateInstallRoot } from "./update-install-root.js";
import { withRetainedUpdateRuntime } from "./update-retained-runtime.js";

const fixtures = createPublicationTestFixture();

it.skipIf(process.platform === "win32")(
  "keeps npm package content readable and executable across retain and restore",
  fixtures.withFixture(async (f) => {
    const modes = [
      ["", 0o755],
      ["dist", 0o755],
      ["package.json", 0o644],
      ["dist/index.js", 0o755],
    ] as const;
    for (const [relative, mode] of modes) {
      fs.chmodSync(path.join(f.packageRoot, relative), mode);
    }
    const expectModes = (packageRoot: string) => {
      expect(
        modes.map(([relative]) => fs.statSync(path.join(packageRoot, relative)).mode & 0o777),
      ).toEqual(modes.map(([, mode]) => mode));
    };
    await withPublicationFence(f.packageRoot, async (fence) => {
      const { result, transaction } = await runPublicationSwap(f, fence);
      expect(result.status, result.step.stderrTail ?? undefined).toBe("committed");
      const anchor = resolvePackageActivationAnchor(f.packageRoot);
      expectModes(path.join(anchor, "previous"));
      expect(fs.statSync(anchor).mode & 0o777).toBe(0o700);
      await expect(transaction!.rollback(fence.assertCurrent)).resolves.toMatchObject({
        exitCode: 0,
      });
      expectModes(f.packageRoot);
      await transaction!.complete({ activationVerified: true }, fence.assertCurrent);
    });
  }),
);

it.skipIf(process.platform === "win32")(
  "accepts present and temporarily missing npm roots through a canonical directory alias",
  fixtures.withFixture(async (f) => {
    const aliasPrefix = path.join(fixtures.root, "live-alias");
    fs.symlinkSync(path.join(fixtures.root, "live"), aliasPrefix, "dir");
    const aliasGlobalRoot = path.join(aliasPrefix, "lib", "node_modules");
    const aliasPackageRoot = path.join(aliasGlobalRoot, "openclaw");
    const absentAliasPackageRoot = path.join(aliasGlobalRoot, "absent-openclaw");
    expect(resolveUpdateInstallRoot(absentAliasPackageRoot)).toBe(
      path.join(fs.realpathSync.native(aliasGlobalRoot), "absent-openclaw"),
    );
    const danglingAliasPackageRoot = path.join(aliasGlobalRoot, "dangling-openclaw");
    fs.symlinkSync(path.join(fixtures.root, "missing-target"), danglingAliasPackageRoot, "dir");
    expect(resolveUpdateInstallRoot(danglingAliasPackageRoot)).toBe(
      path.resolve(danglingAliasPackageRoot),
    );
    const installTarget = createNpmTarget(aliasGlobalRoot);
    await withUpdateCommandExecutor(randomUUID(), async (executor) => {
      const fence = await executor.enter(aliasPackageRoot);
      const { result, transaction } = await runPublicationSwap(f, fence, { installTarget });
      expect(result.status, result.step.stderrTail ?? undefined).toBe("committed");
      expect(transaction).toBeDefined();
      await transaction!.complete({ activationVerified: true }, fence.assertCurrent);
      expect(manifest(f.packageRoot)).toEqual({ name: "openclaw", version: "2.0.0" });
    });
  }),
);

it.skipIf(process.platform === "win32").each(["owned", "replacement"] as const)(
  "completes real launcher publication and binds retirement to its %s directory",
  fixtures.withFixture(async (f, retirement: string) => {
    fs.writeFileSync(path.join(f.packageRoot, "previous.payload"), "previous bytes");
    fs.writeFileSync(path.join(f.params.stage.packageRoot, "candidate.payload"), "candidate bytes");
    const reads = { previous: 0, candidate: 0 };
    interceptPackageFileHashes((file, _stat, next) => {
      const name = path.basename(file);
      if (name === "previous.payload") {
        reads.previous++;
      }
      if (name === "candidate.payload") {
        reads.candidate++;
      }
      return next();
    });
    await withPublicationFence(f.packageRoot, async (fence) => {
      const { result, transaction } = await runPublicationSwap(f, fence);
      expect(result.status, result.step.stderrTail ?? undefined).toBe("committed");
      expect(read(f.launcher)).toBe("candidate launcher\n");
      expect(manifest(f.packageRoot).version).toBe("2.0.0");
      const anchor = resolvePackageActivationAnchor(f.packageRoot);
      const record = openPackageActivationJournal(anchor).read();
      expect(record.phase).toBe("publication-complete");
      expect(record.publications).toEqual([
        { name: "openclaw", identity: packageActivationIdentity(f.launcher, "launcher") },
      ]);
      expect(transaction).toBeDefined();
      expect(reads).toEqual({ previous: 2, candidate: 1 });
      if (retirement === "replacement") {
        const obsolete = path.join(anchor, "previous");
        const retained = path.join(fixtures.root, "retained-previous");
        const remove = packageFilesystem.removePackagePath;
        vi.spyOn(packageFilesystem, "removePackagePath").mockImplementation(
          async (target, assertion) => {
            if (target === obsolete) {
              fs.renameSync(target, retained);
              fs.mkdirSync(target);
              fs.writeFileSync(path.join(target, "successor.txt"), "foreign retirement owner");
            }
            return remove(target, assertion);
          },
        );
        await expect(
          transaction!.complete({ activationVerified: true }, fence.assertCurrent),
        ).resolves.toMatchObject({
          name: "package-backup-retention",
          advisory: { kind: "recoverable-maintenance" },
        });
        const evidence = `${anchor}.superseded-${record.descriptor.operationId}`;
        expect(read(evidence, "previous/successor.txt")).toBe("foreign retirement owner");
        expect(manifest(retained).version).toBe("1.0.0");
        expect(() => assertNoPendingPackageActivation(f.packageRoot)).not.toThrow();
      } else {
        fs.writeFileSync(path.join(anchor, "previous", "previous.payload"), "obsolete bytes");
        await transaction!.complete({ activationVerified: true }, fence.assertCurrent);
        expect(reads).toEqual({ previous: 2, candidate: 1 });
        expect(fs.existsSync(anchor)).toBe(false);
        await writePackageRoot(f.params.stage.packageRoot, "3.0.0");
        await fixtures.writePostCoreCapability(f.params.stage.packageRoot);
        fs.mkdirSync(f.params.stage.layout.binDir, { recursive: true });
        fs.writeFileSync(
          path.join(f.params.stage.layout.binDir, "openclaw"),
          "candidate launcher\n",
        );
        const { result: next, transaction: nextTransaction } = await runPublicationSwap(f, fence);
        expect(next.status, next.step.stderrTail ?? undefined).toBe("committed");
        await expect(
          transaction!.complete({ activationVerified: true }, fence.assertCurrent),
        ).resolves.toBeUndefined();
        expect(openPackageActivationJournal(anchor).read().phase).toBe("publication-complete");
        await nextTransaction!.complete({ activationVerified: true }, fence.assertCurrent);
        expect(fs.existsSync(anchor)).toBe(false);
        expect(manifest(f.packageRoot).version).toBe("3.0.0");
      }
      expect(read(f.launcher)).toBe("candidate launcher\n");
    });
  }),
);

it.skipIf(process.platform === "win32").each(["activation", "publication", "retirement"] as const)(
  "detects same-window candidate drift only when recovery reopens %s",
  fixtures.withFixture(async (f, boundary: string) => {
    const name = "mapped.payload";
    const staged = path.join(f.params.stage.packageRoot, name);
    fs.writeFileSync(staged, "previous bytes");
    const unchanged = fs.lstatSync(staged, { bigint: true });
    const lstat = fsp.lstat.bind(fsp);
    vi.spyOn(fsp, "lstat").mockImplementation((...args) =>
      path.basename(String(args[0])) === name && args[1]?.bigint
        ? Promise.resolve(unchanged)
        : lstat(...args),
    );
    let changedBytesRead = false;
    interceptPackageFileHashes(async (file, _stat, next) => {
      if (path.basename(file) === name) {
        const contents = fs.readFileSync(file);
        changedBytesRead ||= contents.toString() === "modified bytes";
        return createHash("sha256").update(contents).digest("hex");
      }
      return next();
    });
    const anchor = resolvePackageActivationAnchor(f.packageRoot);
    const change = (directory: string) =>
      fs.writeFileSync(path.join(directory, name), "modified bytes");
    const rename = fsp.rename.bind(fsp);
    vi.spyOn(fsp, "rename").mockImplementation(async (from, to) => {
      await rename(from, to);
      if (boundary === "publication" && from === path.join(anchor, "candidate")) {
        change(String(to));
      }
    });
    await withPublicationFence(f.packageRoot, async (fence) => {
      const { result, transaction } = await runPublicationSwap(f, fence, {
        beforeActivate: async () => {
          if (boundary === "activation") {
            change(path.join(anchor, "candidate"));
          }
        },
      });
      expect(result.status, result.step.stderrTail ?? undefined).toBe("committed");
      expect(transaction).toBeDefined();
      if (boundary === "retirement") {
        change(f.packageRoot);
      }
      expect(changedBytesRead).toBe(false);
    });
    const record = openPackageActivationJournal(anchor).read();
    await expect(
      runPackageActivationRecovery(anchor, "retire", record.descriptor.operationId),
    ).rejects.toThrow("Package publication object changed");
    expect(changedBytesRead).toBe(true);
    expect(read(f.launcher)).toBe("candidate launcher\n");
    expect(read(anchor, "previous", "package.json")).toContain('"version":"1.0.0"');
    expect(read(f.packageRoot, name)).toBe("modified bytes");
    expect(await fsp.lstat(path.join(f.packageRoot, name), { bigint: true })).toEqual(unchanged);
  }),
);

it.skipIf(process.platform === "win32")(
  "admits a second publication after the live sibling refusal is resolved",
  fixtures.withFixture(async (f) => {
    const refusal = new Error("A live sibling still uses this installation");
    const onTransaction = vi.fn();
    await withPublicationFence(f.packageRoot, async (fence) => {
      await expect(
        swapStagedPackageInstall({
          ...f.params,
          activation: publicationActivation(fence),
          beforeActivate: async () => {
            throw refusal;
          },
          onTransaction,
        }),
      ).rejects.toMatchObject({ cause: refusal });
    });
    expect(onTransaction).not.toHaveBeenCalled();
    expect(read(f.launcher)).toBe("old launcher\n");
    expect(read(f.packageRoot, "package.json")).toContain('"version":"1.0.0"');

    assertNoPendingPackageActivation(f.packageRoot);
    await writePackageRoot(f.params.stage.packageRoot, "2.0.0");
    await fixtures.writePostCoreCapability(f.params.stage.packageRoot);
    fs.mkdirSync(f.params.stage.layout.binDir, { recursive: true });
    fs.writeFileSync(path.join(f.params.stage.layout.binDir, "openclaw"), "candidate launcher\n");
    await withRetainedUpdateRuntime(
      pathToFileURL(path.join(f.packageRoot, "dist/index.js")).href,
      async (retain) => {
        await withPublicationFence(f.packageRoot, async (fence) => {
          await retain({
            mutationRoots: [f.packageRoot],
            installTarget: f.params.installTarget,
            timeoutMs: 30_000,
            assertCurrent: fence.assertCurrent,
          });
          const journal = resolvePackageActivationJournalPath(
            resolvePackageActivationAnchor(f.packageRoot),
          );
          expect(fs.statSync(journal).nlink).toBe(1);
          assertNoPendingPackageActivation(f.packageRoot);
          const result = await swapStagedPackageInstall({
            ...f.params,
            activation: publicationActivation(fence),
            beforeActivate: async () => {},
          });
          expect(result.status, result.step.stderrTail ?? undefined).toBe("committed");
        });
      },
    );
    assertNoPendingPackageActivation(f.packageRoot);
    expect(read(f.launcher)).toBe("candidate launcher\n");
    expect(read(f.packageRoot, "package.json")).toContain('"version":"2.0.0"');
  }),
);

it.skipIf(process.platform === "win32")(
  "retains prepared recovery when the refused callback has unjoined work",
  fixtures.withFixture(async (f) => {
    const uncertainty = new CommandProcessCleanupError();
    await withPublicationFence(f.packageRoot, async (fence) => {
      await expect(
        swapStagedPackageInstall({
          ...f.params,
          activation: publicationActivation(fence),
          beforeActivate: async () => {
            throw uncertainty;
          },
        }),
      ).rejects.toSatisfy(hasCommandProcessCleanupError);
      const anchor = resolvePackageActivationAnchor(f.packageRoot);
      expect(openPackageActivationJournal(anchor).read().phase).toBe("prepared");
      expect(read(anchor, "candidate", "package.json")).toContain('"version":"2.0.0"');
      expect(() => assertNoPendingPackageActivation(f.packageRoot)).toThrow(
        "Package publication is incomplete",
      );
    });
  }),
);

it.skipIf(process.platform === "win32")(
  "preserves a foreign replacement and both errors when refusal retirement loses its preimage",
  fixtures.withFixture(async (f) => {
    const refusal = new Error("A live sibling still uses this installation");
    const previous = path.join(fixtures.root, "previous-installation");
    await withPublicationFence(f.packageRoot, async (fence) => {
      await expect(
        swapStagedPackageInstall({
          ...f.params,
          activation: publicationActivation(fence),
          beforeActivate: async () => {
            fs.renameSync(f.packageRoot, previous);
            await writePackageRoot(f.packageRoot, "3.0.0");
            throw refusal;
          },
        }),
      ).rejects.toMatchObject({
        cause: {
          cause: refusal,
          errors: [
            refusal,
            expect.objectContaining({
              message: "The installed package is not either recorded generation.",
            }),
          ],
        },
      });
      expect(read(f.packageRoot, "package.json")).toContain('"version":"3.0.0"');
      expect(read(previous, "package.json")).toContain('"version":"1.0.0"');
      expect(read(f.launcher)).toBe("old launcher\n");
      expect(
        openPackageActivationJournal(resolvePackageActivationAnchor(f.packageRoot)).read().phase,
      ).toBe("prepared");
    });
  }),
);

it
  .skipIf(process.platform === "win32")
  .each([
    "commit",
    "rollback",
    "mismatch",
    "creation-acknowledgement",
    "copy-acknowledgement",
    "partial-removal",
    "resume",
  ] as const)(
  "settles an EXDEV package displacement: %s",
  fixtures.withFixture(async (f, outcome: string) => {
    fs.writeFileSync(path.join(f.packageRoot, "previous.payload"), "previous bytes");
    fs.symlinkSync("previous.payload", path.join(f.packageRoot, "payload.link"));
    const originalIdentity = packageActivationIdentity(f.packageRoot, true);
    refusePathExchange("EXDEV: cross-device link not permitted");
    await withPublicationFence(f.packageRoot, async (fence) => {
      const anchor = resolvePackageActivationAnchor(f.packageRoot);
      const rename = fsp.rename.bind(fsp);
      const mkdir = fsp.mkdir.bind(fsp);
      vi.spyOn(fsp, "mkdir").mockImplementation(async (...args) => {
        const result = await mkdir(...args);
        if (
          outcome === "creation-acknowledgement" &&
          (String(args[0]) === path.join(anchor, "previous.copy") ||
            String(args[0]).startsWith(`${anchor}.copy-`))
        ) {
          throw new Error("copy staging creation acknowledgement lost");
        }
        return result;
      });
      let attempts = 0;
      vi.spyOn(fsp, "rename").mockImplementation(async (from, to) => {
        if (from === f.packageRoot && to === path.join(anchor, "previous")) {
          attempts++;
          throw Object.assign(new Error("EXDEV: cross-device link not permitted"), {
            code: "EXDEV",
          });
        }
        await rename(from, to);
        if (outcome === "copy-acknowledgement" && String(from).startsWith(`${anchor}.copy-`)) {
          throw new Error("copy publication acknowledgement lost");
        }
      });
      const copy = publicationCopy.copyPackagePublicationTree;
      vi.spyOn(publicationCopy, "copyPackagePublicationTree").mockImplementation(
        async (...args) => {
          await copy(...args);
          if (outcome === "mismatch") {
            fs.writeFileSync(path.join(args[1], "previous.payload"), "corrupted copy");
          }
        },
      );
      const remove = packageFilesystem.removePackagePath;
      let interrupted = false;
      vi.spyOn(packageFilesystem, "removePackagePath").mockImplementation(async (...args) => {
        if (
          (outcome === "partial-removal" || outcome === "resume") &&
          args[0] === f.packageRoot &&
          !interrupted
        ) {
          interrupted = true;
          fs.unlinkSync(path.join(f.packageRoot, "previous.payload"));
          throw new Error("source removal interrupted");
        }
        return remove(...args);
      });
      const { result, transaction } = await runPublicationSwap(f, fence);
      expect(attempts).toBe(1);
      const succeeded = outcome === "commit" || outcome === "rollback";
      expect(result.status, result.step.stderrTail ?? undefined).toBe(
        succeeded ? "committed" : "failed",
      );
      if (outcome === "mismatch" || outcome === "creation-acknowledgement") {
        expect(result.step.stderrTail).toContain(
          outcome === "mismatch"
            ? "Package copy inventory does not match"
            : "copy staging creation acknowledgement lost",
        );
        expect(packageActivationIdentity(f.packageRoot, true)).toBe(originalIdentity);
        expect(read(f.packageRoot, "previous.payload")).toBe("previous bytes");
        expect(read(f.launcher)).toBe("old launcher\n");
        expect(fs.existsSync(path.join(anchor, "previous"))).toBe(false);
      } else {
        const record = openPackageActivationJournal(anchor).read();
        expect(record.descriptor.previous.identity).not.toBe(originalIdentity);
        expect(record.descriptor.previous.identity).toBe(
          packageActivationIdentity(path.join(anchor, "previous"), true),
        );
        expect(read(anchor, "previous", "previous.payload")).toBe("previous bytes");
        expect(fs.readlinkSync(path.join(anchor, "previous", "payload.link"))).toBe(
          "previous.payload",
        );
      }
      if (outcome === "resume") {
        const owner = createPublicationOwner(
          anchor,
          openPackageActivationJournal(anchor),
          fence.assertCurrent,
        );
        await expect(owner.publish(true)).resolves.toMatchObject({ phase: "publication-complete" });
        await owner.retire();
      } else {
        if (!transaction) {
          throw new Error("Publication did not retain its package transaction.");
        }
        if (outcome !== "commit") {
          await expect(transaction.rollback(fence.assertCurrent)).resolves.toMatchObject({
            exitCode: 0,
          });
          expect(read(f.packageRoot, "previous.payload")).toBe("previous bytes");
          expect(fs.readlinkSync(path.join(f.packageRoot, "payload.link"))).toBe(
            "previous.payload",
          );
          expect(read(f.launcher)).toBe("old launcher\n");
        }
        await transaction.complete({ activationVerified: true }, fence.assertCurrent);
      }
      expect(fs.existsSync(anchor)).toBe(false);
      expect(() => assertNoPendingPackageActivation(f.packageRoot)).not.toThrow();
      if (outcome === "commit" || outcome === "resume") {
        expect(read(f.launcher)).toBe("candidate launcher\n");
        expect(read(f.packageRoot, "package.json")).toContain('"version":"2.0.0"');
      }
    });
  }),
);

it.runIf(pathExchange.supportsPathExchange())(
  "rolls back a publication stopped with the candidate under the previous name",
  fixtures.withFixture(async (f) => {
    const anchor = resolvePackageActivationAnchor(f.packageRoot);
    const versions = () =>
      [f.packageRoot, path.join(anchor, "previous"), path.join(anchor, "candidate")].map(
        (directory) => (fs.existsSync(directory) ? manifest(directory).version : null),
      );
    vi.spyOn(pathExchange, "exchangePaths").mockRejectedValue(new Error("exchange stopped"));
    await withPublicationFence(f.packageRoot, async (fence) => {
      const { result, transaction } = await runPublicationSwap(f, fence);
      expect(result.status).toBe("failed");
      expect(result.step.stderrTail).toContain("exchange stopped");
      expect(openPackageActivationJournal(anchor).read()).toMatchObject({
        phase: "publishing",
        intent: { kind: "publish" },
        publications: [],
      });
      expect(versions()).toEqual(["1.0.0", "2.0.0", null]);
      expect(() => assertNoPendingPackageActivation(f.packageRoot)).toThrow("incomplete");
      await expect(settlePendingPackageActivation(f.packageRoot)).rejects.toThrow(
        "Another update executor owns this installation",
      );
      expect(versions()).toEqual(["1.0.0", "2.0.0", null]);
      if (!transaction) {
        throw new Error("Failed publication did not retain its package transaction.");
      }
      await expect(transaction.rollback(fence.assertCurrent)).resolves.toMatchObject({
        exitCode: 0,
      });
      expect(openPackageActivationJournal(anchor).read().phase).toBe("aborted");
      expect(versions()).toEqual(["1.0.0", null, "2.0.0"]);
      await transaction.complete({ activationVerified: true }, fence.assertCurrent);
      expect(fs.existsSync(anchor)).toBe(false);
      expect(read(f.launcher)).toBe("old launcher\n");
    });
  }),
);

it.skipIf(process.platform === "win32")(
  "retires an untouched publication after its first package rename is refused",
  fixtures.withFixture(async (f) => {
    await withPublicationFence(f.packageRoot, async (fence) => {
      const anchor = resolvePackageActivationAnchor(f.packageRoot);
      const rename = fsp.rename.bind(fsp);
      let refused = false;
      refusePathExchange("EPERM: operation not permitted");
      vi.spyOn(fsp, "rename").mockImplementation(async (from, to) => {
        if (!refused && from === f.packageRoot && to === path.join(anchor, "previous")) {
          refused = true;
          throw new Error("package displacement refused");
        }
        return rename(from, to);
      });
      const { result, transaction } = await runPublicationSwap(f, fence);
      expect(result.status).toBe("failed");
      expect(refused).toBe(true);
      expect(openPackageActivationJournal(anchor).read().phase).toBe("publishing");
      if (!transaction) {
        throw new Error("Failed publication did not retain its package transaction.");
      }
      await expect(transaction.rollback(fence.assertCurrent)).resolves.toMatchObject({
        exitCode: 0,
      });
      expect(openPackageActivationJournal(anchor).read().phase).toBe("aborted");
      await transaction.complete({ activationVerified: true }, fence.assertCurrent);
      expect(fs.existsSync(anchor)).toBe(false);
      expect(read(f.packageRoot, "package.json")).toContain('"version":"1.0.0"');
    });
  }),
);

it.skipIf(process.platform === "win32").each(["directory", "parent"] as const)(
  "preserves replacement %s contents when recovery snapshot transport fails",
  (replacement) =>
    fixtures.lifetime.run(async () => {
      const f = await fixtures.prepare();
      const journalPath = resolvePackageActivationJournalPath(f.anchor);
      const before = fs.readFileSync(journalPath);
      const open = nodeSqlite.openNodeSqliteDatabase;
      let hot = false;
      vi.spyOn(nodeSqlite, "openNodeSqliteDatabase").mockImplementation((file, ...args) => {
        if (!hot && file.includes("operation.sqlite")) {
          hot = true;
          throw Object.assign(new Error("read-only hot journal"), { errcode: 776 });
        }
        return open(file, ...args);
      });
      let successor = "";
      const retained = path.join(fixtures.root, "retained-snapshot-owner");
      const interrupted = new Error("snapshot transport interrupted");
      const copy = vi
        .spyOn(snapshot, "createVerifiedSqliteSnapshot")
        .mockImplementation(async ({ targetPath }) => {
          const directory = path.dirname(targetPath);
          await Promise.resolve();
          const replaced =
            replacement === "directory" ? directory : resolvePackageActivationControl(f.anchor);
          fs.renameSync(replaced, retained);
          fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
          successor = path.join(directory, "successor.txt");
          fs.writeFileSync(successor, "foreign snapshot owner");
          throw interrupted;
        });
      await expect(openPackageActivationJournal(f.anchor).readForRecovery()).rejects.toMatchObject({
        cause: interrupted,
      });
      expect(hot).toBe(true);
      expect(copy).toHaveBeenCalledOnce();
      expect(fs.readFileSync(successor, "utf8")).toBe("foreign snapshot owner");
      expect(
        fs.readFileSync(
          replacement === "parent" ? path.join(retained, "operation.sqlite") : journalPath,
        ),
      ).toEqual(before);
      expect(fs.existsSync(retained)).toBe(true);
    }),
);
