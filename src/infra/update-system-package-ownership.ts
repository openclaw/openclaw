import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs/promises";
import path from "node:path";
import { extractErrorCode } from "@openclaw/normalization-core/error-coercion";
import { normalizeSupportDiagnosticErrorCode } from "../logging/diagnostic-support-redaction.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { runCommandBuffered } from "../process/exec.js";
import { getOrCreatePromise } from "../shared/lazy-promise.js";
import { ABSOLUTE_DEADLINE_EXPIRED, awaitWithinDeadline } from "../utils/absolute-deadline.js";
import { UpdatePreMutationError } from "./update-pre-mutation-error.js";

export const PKG_INSPECTION_TIMEOUT_MS = 30_000;

// Each check asks the manager who owns a few paths. With -q, both managers print
// one owner per owned path on stdout and nothing else there. `notOwned` recognizes
// a completed query that owns none of them; any other result leaves ownership unknown.
const PACKAGE_OWNERS = [
  {
    platform: "freebsd",
    manager: "pkg",
    label: "FreeBSD pkg",
    // -N prevents the base-system pkg launcher from bootstrapping. Pin the builtin
    // which: pkg expands aliases once, and plugin initialization precedes dispatch.
    command: ["/usr/sbin/pkg", "-N", "which", "-q"],
    env: { ALIAS: "which=which", PKG_ENABLE_PLUGINS: "no" },
    // pkg which matches registered paths literally and exits with the status of the
    // last path; an unregistered one exits 1 silently, errors go to stderr (src/which.c).
    notOwned: (code: number | null, stderr: string) => code === 1 && stderr === "",
    guidance: "Update it through pkg or the Ports deployment that owns it",
  },
  {
    platform: "linux",
    manager: "pacman",
    label: "pacman",
    command: ["pacman", "-Qqo"],
    env: { LC_ALL: "C" },
    // pacman -Qo exits with the number of unowned paths and reports each one as
    // "No package owns <path>" (src/pacman/query.c); LC_ALL=C pins that text. Its
    // warnings, such as a missing sync database, may precede the answer.
    notOwned: (code: number | null, stderr: string, paths: string[]) => {
      const lines = stderr.split("\n");
      return (
        code === paths.length &&
        paths.every((file) => lines.includes(`error: No package owns ${file}`))
      );
    },
    guidance: "Update with `pacman -Syu` or your AUR helper",
  },
] as const;

function packageOwner() {
  return PACKAGE_OWNERS.find((owner) => owner.platform === process.platform);
}

export class SystemPackageOwnershipError extends UpdatePreMutationError {
  readonly owned: boolean;
  constructor(
    kind: "owned-install" | "ownership-unavailable",
    diagnostic?: { code?: string } | { budgetMs: number },
  ) {
    const owner = packageOwner() ?? PACKAGE_OWNERS[0];
    const code =
      diagnostic && "code" in diagnostic
        ? normalizeSupportDiagnosticErrorCode(diagnostic.code)
        : undefined;
    super(
      `${owner.manager}-${kind}`,
      kind === "owned-install"
        ? `This installation contains files installed by ${owner.label}. ${owner.guidance}; openclaw update will not replace package-owned files.`
        : diagnostic && "budgetMs" in diagnostic
          ? `The ${owner.label} owner query did not finish within ${diagnostic.budgetMs} ms.`
          : `The ${owner.label} owner query failed${code ? ` (${code})` : ""}.`,
    );
    this.owned = kind === "owned-install";
  }
}

export type SystemPackageOwnershipInspection = ReturnType<
  typeof createSystemPackageOwnershipInspection
>;

const ownershipRuns = new AsyncLocalStorage<{ unavailable: boolean }>();

/** Stop asking an absent or failed manager until this update operation settles. */
export function withSystemPackageOwnershipRun<T>(run: () => Promise<T>): Promise<T> {
  return ownershipRuns.run({ unavailable: false }, run);
}

// Like pacman, ask about the lexical path when a path cannot be canonicalized.
const canonicalPath = (file: string) => fs.realpath(file).catch(() => file);

const log = createSubsystemLogger("update");

/** One planning snapshot; create a fresh inspection before installation effects. */
export function createSystemPackageOwnershipInspection(
  timeoutMs = PKG_INSPECTION_TIMEOUT_MS,
  options: {
    onWarning?: (message: string) => void;
  } = {},
) {
  const owner = packageOwner();
  const backend = ownershipRuns.getStore() ?? { unavailable: false };
  const assertions = new Map<string, Promise<void>>();
  const budget = Number.isFinite(timeoutMs)
    ? Math.min(PKG_INSPECTION_TIMEOUT_MS, Math.max(1, timeoutMs))
    : PKG_INSPECTION_TIMEOUT_MS;
  // All queries of this inspection share one short budget, independent of the
  // package manager's potentially much longer installation timeout.
  let deadline: number | undefined;
  const assertUnowned = async (
    manager: NonNullable<typeof owner>,
    root: string,
    entryOnly: boolean,
    deadlineAt: number,
  ) => {
    // pkg matches paths literally, so ask about the lexical and the canonical entry.
    // pkg registers no directories; every installation has its own package.json.
    const entry = path.join(await canonicalPath(path.dirname(root)), path.basename(root));
    const paths = new Set([root, entry]);
    if (!entryOnly) {
      paths.add(path.join(root, "package.json"));
      paths.add(path.join(await canonicalPath(root), "package.json"));
    }
    const asked = [...paths];
    const result = await runCommandBuffered([...manager.command, ...asked], {
      timeoutMs: Math.max(1, deadlineAt - Date.now()),
      env: manager.env,
      maxOutputBytes: 64 * 1024,
    });
    if (result.termination === "error" && extractErrorCode(result.error) === "ENOENT") {
      backend.unavailable = true;
      return;
    }
    if (result.termination === "exit" && result.stdout.length > 0) {
      throw new SystemPackageOwnershipError("owned-install");
    }
    if (
      result.termination !== "exit" ||
      !manager.notOwned(result.code, result.stderr.toString("utf8"), asked)
    ) {
      throw new SystemPackageOwnershipError(
        "ownership-unavailable",
        result.termination === "timeout"
          ? { budgetMs: budget }
          : { code: extractErrorCode(result.error) },
      );
    }
  };
  const inspect = (root: string | null | undefined, entryOnly = false) => {
    if (!owner || !root || backend.unavailable) {
      return Promise.resolve();
    }
    const resolvedRoot = path.resolve(root);
    return getOrCreatePromise(assertions, `${entryOnly}:${resolvedRoot}`, async () => {
      const deadlineAt = (deadline ??= Date.now() + budget);
      const outcome = await awaitWithinDeadline(
        () => assertUnowned(owner, resolvedRoot, entryOnly, deadlineAt),
        deadlineAt,
      );
      if (outcome === ABSOLUTE_DEADLINE_EXPIRED) {
        throw new SystemPackageOwnershipError("ownership-unavailable", { budgetMs: budget });
      }
    }).catch((error: unknown) => {
      if (!(error instanceof SystemPackageOwnershipError) || error.owned) {
        throw error;
      }
      if (backend.unavailable) {
        return;
      }
      backend.unavailable = true;
      const warn = options.onWarning ?? ((message: string) => log.warn(message));
      warn(`${error.message} Continuing without verified system-package ownership.`);
    });
  };
  return {
    assertUnowned: (root: string | null | undefined) => inspect(root),
    assertEntryUnowned: (file: string) => inspect(file, true),
  };
}
