import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { resolveConfigPath, resolveIsConfigReadOnly, resolveStateDir } from "../config/paths.js";
import { syncDirectoryIfSupported } from "../infra/directory-durability.js";
import { acquireGatewayLock } from "../infra/gateway-lock.js";
import { matchesLegacyGitLauncher } from "../infra/git-release-launcher.js";
import { GIT_RELEASE_LAUNCHER } from "../infra/git-release-paths.js";
import { readPackageReleaseLeases } from "../infra/package-release-lease.js";
import {
  capturePackageReleaseSlot,
  readPackageReleaseIdentity,
  switchPackageReleaseLink,
} from "../infra/package-release-slot.js";
import {
  resolvePackageActivationAnchor,
  resolvePackageActivationJournalPath,
} from "../infra/package-update-activation-paths.js";
import { detectGlobalInstallManagerForRoot } from "../infra/update-global.js";
import { findActiveUpdateRun } from "../infra/update-run-reader.js";
import {
  assertUpdateRecoveryAdmission,
  readUpdateRecoveryAdmissionFactsAsync,
} from "../infra/update-run-recovery-admission.js";
import { assertUpdateRecoveryAdmissionFacts } from "../infra/update-run-recovery.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { attachLauncher } from "./attach-launcher.js";
import { checkUpdateInstallationSlot, detectUpdateInstall } from "./installation-identity.js";
import { isManagedReleaseLauncher } from "./launcher.js";
import {
  assertNoLauncher,
  assertStoppedService,
  checkServingLoader,
  observeServingGit,
  requireRegistration,
  verifyGitWorktrees,
  waitForServiceStop,
} from "./legacy-serving-git.js";
import { legacyTrialSchema } from "./legacy-trial-record.js";
import { captureServingRelease, verifyServingRelease } from "./serving-release.js";
import { acquireUpdateLock, resolvePrefix } from "./store.js";

const legacyTarget = /^releases\/git-[a-z0-9]+-[a-f0-9]{8}\/openclaw$/u;

const deferred = legacyTrialSchema
  .extend({
    target: z.string().regex(legacyTarget),
    attempts: z.literal(0),
    pending: z.literal(true),
    config: z.string(),
  })
  .strict();

function exists(file: string) {
  return Boolean(fs.lstatSync(file, { throwIfNoEntry: false }));
}

function stamp(file: string, kind: "file" | "directory" | "link" = "file") {
  const s = fs.lstatSync(file, { bigint: true });
  requireRegistration(
    Number(s.uid) === process.getuid?.() &&
      (kind === "directory"
        ? s.isDirectory() && fs.realpathSync(file) === file
        : kind === "link"
          ? s.isSymbolicLink()
          : s.isFile() && s.nlink === 1n && s.size <= 131072n),
    `unexpected type or owner at ${file}`,
  );
  return kind === "directory" ? `${s.dev}:${s.ino}` : `${s.dev}:${s.ino}:${s.ctimeNs}`;
}

export async function registerServingGit(params: {
  invokingRoot: string;
  releaseId: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  notify: (message: string) => void;
}) {
  const { invokingRoot, env, releaseId, timeoutMs } = params;
  requireRegistration(
    !resolveIsConfigReadOnly(env) && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/u.test(releaseId),
    "expected a writable Linux user installation and a release ID",
  );
  const state = resolveStateDir(env);
  const prefix = resolvePrefix(env);
  const releases = path.join(prefix, "releases");
  const slot = path.join(prefix, "openclaw");
  const launcher = path.join(prefix, GIT_RELEASE_LAUNCHER);
  const trial = path.join(releases, ".trial");
  const lock = path.join(releases, ".update.lock");
  const release = path.join(releases, releaseId, "openclaw");
  assertNoLauncher();
  requireRegistration(!exists(lock), "update lock present");
  const initial = [stamp(trial), stamp(launcher), stamp(slot, "link")];
  const bytes = fs.readFileSync(trial, "utf8");
  const raw: unknown = JSON.parse(bytes);
  const parsed = deferred.safeParse(raw);
  requireRegistration(
    parsed.success &&
      JSON.stringify(raw) === bytes &&
      parsed.data.config === resolveConfigPath(env) &&
      parsed.data.createdAt > 0 &&
      parsed.data.createdAt <= Date.now(),
    "expected a canonical never-started trial for this config",
  );
  const record = parsed.data;
  const legacy = path.join(prefix, record.target);
  const dirs = [
    state,
    prefix,
    releases,
    path.dirname(release),
    release,
    path.dirname(legacy),
    legacy,
  ];
  const directoryIds = () => dirs.map((d) => stamp(d, "directory"));
  const ids = directoryIds();
  requireRegistration(
    new Set(ids).size === ids.length && (fs.statSync(state).mode & 0o077) === 0,
    "ambiguous or shared release layout",
  );
  const before = await capturePackageReleaseSlot(slot);
  requireRegistration(
    before.kind === "link" &&
      before.target === record.previous &&
      path.basename(before.release.path) === "openclaw" &&
      before.release.version &&
      before.release.build &&
      before.release.build !== record.buildId &&
      path.relative(prefix, before.release.path) === record.previous &&
      (await detectUpdateInstall(before.release.path)).kind === "package" &&
      (await detectGlobalInstallManagerForRoot(
        runCommandWithTimeout,
        before.release.path,
        10000,
      )) === "npm",
    "previous selection is not the original global npm package",
  );
  const rejected = await readPackageReleaseIdentity(legacy);
  requireRegistration(
    rejected.build === record.buildId &&
      rejected.version === record.version &&
      matchesLegacyGitLauncher(fs.readFileSync(launcher)),
    "unrecognized trial or launcher",
  );
  const runId = randomUUID();
  const held = await acquireUpdateLock({ runId, deadlineMs: timeoutMs }, prefix);
  requireRegistration(held.acquired, "another update is preparing");
  try {
    requireRegistration(!held.reclaimedRunId, "interrupted updater");
    const lockId = stamp(lock);
    function owned() {
      for (const name of fs.readdirSync(releases)) {
        if (name === ".update.lock" || name === ".trial") {
          continue;
        }
        const dir = path.join(releases, name);
        stamp(dir, "directory");
        if (name === ".leases") {
          continue;
        }
        const tree = path.join(dir, "openclaw");
        requireRegistration(
          (name === releaseId || legacyTarget.test(path.relative(prefix, tree))) &&
            fs.readdirSync(dir).length === 1 &&
            fs.lstatSync(tree).isDirectory() &&
            fs.lstatSync(path.join(tree, ".git")).isFile(),
          "unexpected release or restoration evidence",
        );
      }
      for (const tree of [legacy, release]) {
        const id = path.basename(path.dirname(tree));
        const leases = path.join(releases, ".leases", id);
        if (exists(leases)) {
          stamp(leases, "directory");
          requireRegistration(!readPackageReleaseLeases(prefix, id).live, "release in use");
        }
      }
      requireRegistration(
        stamp(lock) === lockId &&
          JSON.parse(fs.readFileSync(lock, "utf8")).runId === runId &&
          isDeepStrictEqual(directoryIds(), ids),
        "lost update ownership",
      );
    }
    function unchanged() {
      owned();
      assertNoLauncher();
      requireRegistration(
        isDeepStrictEqual([stamp(trial), stamp(launcher), stamp(slot, "link")], initial) &&
          fs.readFileSync(trial, "utf8") === bytes,
        "legacy registration changed",
      );
    }
    unchanged();
    const serving = await observeServingGit(invokingRoot, env);
    requireRegistration(
      serving.build !== record.buildId && serving.build !== before.release.build,
      "ambiguous serving build",
    );
    async function admit() {
      await assertUpdateRecoveryAdmission({ env });
      assertUpdateRecoveryAdmissionFacts(await readUpdateRecoveryAdmissionFactsAsync({ env }), {
        env,
      });
      requireRegistration(
        !findActiveUpdateRun({ env }) &&
          ![before.release.path, serving.root, invokingRoot].some((root) =>
            exists(resolvePackageActivationJournalPath(resolvePackageActivationAnchor(root))),
          ),
        "pending recovery or active update",
      );
      await checkUpdateInstallationSlot(before.release.path, env);
      requireRegistration(
        isDeepStrictEqual(await capturePackageReleaseSlot(slot), before) &&
          isDeepStrictEqual(await readPackageReleaseIdentity(legacy), rejected),
        "previous selection or trial changed",
      );
    }
    await admit();
    const candidate = await verifyGitWorktrees(serving, release, legacy, env);
    await checkServingLoader(release, env);
    requireRegistration(
      isDeepStrictEqual(await observeServingGit(invokingRoot, env), serving),
      "serving instance changed",
    );
    unchanged();
    params.notify(
      "Verified serving Git build. Stop the service through its owner now; keep it stopped until repair returns.",
    );
    await waitForServiceStop(serving, env, timeoutMs);
    unchanged();
    const custody = await acquireGatewayLock({ env, role: "sqlite-maintenance", timeoutMs });
    requireRegistration(custody, "maintenance custody unavailable");
    try {
      return await custody.run(async () => {
        requireRegistration(custody.stateDir === state, "wrong maintenance owner");
        await assertStoppedService(serving, env);
        await admit();
        requireRegistration(
          isDeepStrictEqual(candidate, await verifyGitWorktrees(serving, release, legacy, env)),
          "release changed during admission",
        );
        custody.assertCurrent();
        unchanged();
        const evidence = fs.mkdtempSync(path.join(state, "legacy-registration-"));
        const saved = path.join(evidence, "trial.saved");
        const old = path.join(evidence, "launcher.saved");
        function receipt(name: string, data: unknown) {
          fs.writeFileSync(path.join(evidence, name), JSON.stringify(data), {
            flag: "wx",
            mode: 0o600,
            flush: true,
          });
        }
        receipt("before.json", {
          runId,
          before,
          candidate,
          rejected,
          sha: serving.sha,
          artifact: serving.artifact,
        });
        await syncDirectoryIfSupported(evidence);
        await syncDirectoryIfSupported(state);
        custody.assertCurrent();
        unchanged();
        // Never re-arm the unrelated build, even after interruption. The direct
        // service and its runtime are untouched and remain the recovery path.
        fs.renameSync(launcher, old);
        try {
          await syncDirectoryIfSupported(prefix);
          await syncDirectoryIfSupported(evidence);
          custody.assertCurrent();
          owned();
          assertNoLauncher();
          requireRegistration(
            !exists(launcher) &&
              matchesLegacyGitLauncher(fs.readFileSync(old)) &&
              stamp(trial) === initial[0] &&
              stamp(slot, "link") === initial[2],
            "activation during repair",
          );
          fs.renameSync(trial, saved);
          await syncDirectoryIfSupported(releases);
          await syncDirectoryIfSupported(evidence);
          const quiet = () => {
            custody.assertCurrent();
            owned();
            assertNoLauncher();
            requireRegistration(
              !exists(launcher) && !exists(trial) && fs.readFileSync(saved, "utf8") === bytes,
              "activation during repair",
            );
          };
          const selected = path.relative(prefix, release);
          await switchPackageReleaseLink({
            slot,
            expected: before,
            target: selected,
            assertCurrent: quiet,
            assertCandidate: async () => {
              await assertStoppedService(serving, env);
              await admit();
              requireRegistration(
                isDeepStrictEqual(
                  await verifyGitWorktrees(serving, release, legacy, env),
                  candidate,
                ),
                "release replaced",
              );
            },
          });
          quiet();
          await checkUpdateInstallationSlot(invokingRoot, env);
          const registered = await captureServingRelease({
            runningRoot: invokingRoot,
            runningVersion: serving.version,
            prefix,
            env,
            trial: null,
          });
          requireRegistration(
            registered.root === release &&
              registered.sha === serving.sha &&
              isDeepStrictEqual(registered.selection?.capture.release, candidate),
            "selected release changed",
          );
          await verifyServingRelease(registered);
          quiet();
          await attachLauncher({
            prefix,
            runningRoot: release,
            selected,
            convertService: false,
            env,
          });
          await syncDirectoryIfSupported(prefix);
          await verifyServingRelease(registered);
          await assertStoppedService(serving, env);
          custody.assertCurrent();
          owned();
          requireRegistration(
            !exists(trial) && (await isManagedReleaseLauncher(launcher, env)),
            "unexpected launcher or trial",
          );
          const result = { runId, build: serving.build, sha: serving.sha, selected, evidence };
          receipt("after.json", result);
          await syncDirectoryIfSupported(evidence);
          return result;
        } catch (cause) {
          throw new Error(
            `Registration interrupted. Keep the launcher offline; inspect ${evidence} and recover via the original direct service.`,
            { cause },
          );
        }
      });
    } finally {
      await custody.release();
    }
  } finally {
    await held.release();
  }
}
