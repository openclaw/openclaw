import type { BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { isPathInside } from "@openclaw/fs-safe/path";
import { hasErrnoCode } from "../infra/errno.js";
import { isMissingPathError } from "../infra/errors.js";
import { canonicalizeForContainment, type ContainmentPath } from "../infra/path-containment.js";
import { resolveHomeDir, shortenHomeInString } from "../utils.js";

export type CleanupPathEntry = {
  requested: string;
  parent: string;
  entry: string;
  stat?: BigIntStats;
};

// Inputs must be captured directory entries. Folding their spelling would
// conflate distinct entries on case-sensitive Windows volumes.
export function isCleanupEntryInside(parent: string, target: string): boolean {
  return (
    parent === target ||
    target.startsWith(parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`)
  );
}

type LinkFields = {
  requested: string;
  rawTarget: string;
  target: string;
  cycle: boolean;
};

type UnlistedLinkIdentity = {
  lookup: string;
  parent: string;
  parentStat: BigIntStats;
  stat: BigIntStats;
  rawTarget: string;
};

export type CleanupUnlistedLink = LinkFields & UnlistedLinkIdentity & { kind: "unlisted" };

type CleanupPathLink = (LinkFields & { kind: "named"; entry: string }) | CleanupUnlistedLink;

type EntryCapture =
  | { kind: "captured"; value: Omit<CleanupPathEntry, "requested"> }
  | { kind: "unlisted"; value: UnlistedLinkIdentity };

type UnresolvedPath = {
  requested: string;
  frontier: ContainmentPath & { kind: "unresolved" };
  lastResolvedParent?: string;
  error?: unknown;
};

type CleanupPathUnresolved = UnresolvedPath & {
  target: string;
  rawSuffix: string;
  via?: CleanupPathLink;
};

class CleanupPathIdentityError extends Error {}

function verificationMessage(target: string): string {
  return `Cannot verify ${shortenHomeInString(target)} before cleanup. Use the exact on-disk entry spelling, restore access or repair its links, then retry.`;
}

function assertKnownIdentity(stat: BigIntStats): void {
  if (
    typeof stat.dev !== "bigint" ||
    typeof stat.ino !== "bigint" ||
    (process.platform === "win32" && (stat.dev === 0n || stat.ino === 0n))
  ) {
    throw new CleanupPathIdentityError("Cleanup path identity could not be verified.");
  }
}

function sameEntry(left: BigIntStats, right: BigIntStats): boolean {
  assertKnownIdentity(left);
  assertKnownIdentity(right);
  return left.dev === right.dev && left.ino === right.ino && left.mode === right.mode;
}

async function captureExistingEntry(entry: string, before: BigIntStats): Promise<EntryCapture> {
  assertKnownIdentity(before);
  const parent = path.dirname(entry);
  if (parent === entry) {
    return { kind: "captured", value: { parent, entry, stat: before } };
  }
  const parentBefore = await fs.lstat(parent, { bigint: true });
  assertKnownIdentity(parentBefore);
  if (!parentBefore.isDirectory()) {
    throw new CleanupPathIdentityError("Cleanup path parent is no longer a real directory.");
  }
  let selected: string;
  if (before.isDirectory() || before.isFile()) {
    // An ordinary file or directory has no terminal link to preserve. Native realpath
    // resolves its spelling without requiring read access to its parent.
    try {
      selected = await fs.realpath(entry);
    } catch (error) {
      throw new CleanupPathIdentityError(
        "Cleanup path changed while resolving its directory entry.",
        {
          cause: error,
        },
      );
    }
  } else {
    let names: string[];
    try {
      names = await fs.readdir(parent);
    } catch (error) {
      if (
        !before.isSymbolicLink() ||
        (!hasErrnoCode(error, "EACCES") && !hasErrnoCode(error, "EPERM"))
      ) {
        throw error;
      }
      const rawTarget = await fs.readlink(entry).catch((cause: unknown) => {
        throw new CleanupPathIdentityError("Cleanup link changed while resolving its entry.", {
          cause,
        });
      });
      const value = { lookup: entry, parent, parentStat: parentBefore, stat: before, rawTarget };
      await assertCleanupUnlistedLinkCurrent({ ...value, requested: entry });
      return { kind: "unlisted", value };
    }
    const requestedName = path.basename(entry);
    let selectedName = requestedName;
    // Literal spelling wins even when another hardlink shares its identity.
    // A filesystem alias needs one unambiguous directory entry, not case folding.
    if (!names.includes(requestedName)) {
      const matches: string[] = [];
      for (const name of names) {
        if (sameEntry(before, await fs.lstat(path.join(parent, name), { bigint: true }))) {
          matches.push(name);
          if (matches.length > 1) {
            break;
          }
        }
      }
      if (matches.length !== 1) {
        throw new CleanupPathIdentityError("Cleanup path has no unambiguous directory entry.");
      }
      selectedName = matches[0]!;
    }
    selected = path.join(parent, selectedName);
  }
  const [parentAfter, originalAfter, selectedAfter] = await Promise.all([
    fs.lstat(parent, { bigint: true }),
    fs.lstat(entry, { bigint: true }),
    selected === entry ? Promise.resolve(before) : fs.lstat(selected, { bigint: true }),
  ]).catch((error: unknown) => {
    throw new CleanupPathIdentityError(
      "Cleanup path changed while resolving its directory entry.",
      {
        cause: error,
      },
    );
  });
  if (
    !sameEntry(parentBefore, parentAfter) ||
    !sameEntry(before, originalAfter) ||
    !sameEntry(before, selectedAfter)
  ) {
    throw new CleanupPathIdentityError("Cleanup path changed while resolving its directory entry.");
  }
  return {
    kind: "captured",
    value: { parent: path.dirname(selected), entry: selected, stat: originalAfter },
  };
}

export async function assertCleanupUnlistedLinkCurrent(
  link: UnlistedLinkIdentity & { requested: string },
): Promise<void> {
  try {
    const parent = await fs.realpath(link.parent);
    const [parentBefore, before] = await Promise.all([
      fs.lstat(link.parent, { bigint: true }),
      fs.lstat(link.lookup, { bigint: true }),
    ]);
    const rawTarget = await fs.readlink(link.lookup);
    const [parentAfter, after] = await Promise.all([
      fs.lstat(link.parent, { bigint: true }),
      fs.lstat(link.lookup, { bigint: true }),
    ]);
    if (
      parent !== link.parent ||
      rawTarget !== link.rawTarget ||
      !sameEntry(link.parentStat, parentBefore) ||
      !sameEntry(link.parentStat, parentAfter) ||
      !sameEntry(link.stat, before) ||
      !sameEntry(link.stat, after)
    ) {
      throw new CleanupPathIdentityError("Cleanup link or its parent changed.");
    }
  } catch (cause) {
    throw new CleanupPathIdentityError(verificationMessage(link.requested), { cause });
  }
}

export function cleanupEntryMayRemoveUnlistedLink(
  removal: CleanupPathEntry,
  retained: CleanupUnlistedLink,
): boolean {
  if (removal.stat?.isDirectory()) {
    return isCleanupEntryInside(removal.entry, retained.parent);
  }
  return Boolean(
    removal.stat && removal.parent === retained.parent && sameEntry(removal.stat, retained.stat),
  );
}

function linkTraversalKey(link: CleanupPathLink): string {
  return link.kind === "named"
    ? JSON.stringify(["named", link.entry])
    : JSON.stringify([
        "unlisted",
        link.parent,
        String(link.parentStat.dev),
        String(link.parentStat.ino),
        String(link.stat.dev),
        String(link.stat.ino),
        String(link.stat.mode),
        link.rawTarget,
      ]);
}

async function inspectPath(
  requested: string,
  probe = requested,
): Promise<
  | { kind: "captured"; value: CleanupPathEntry }
  | { kind: "unresolved"; value: UnresolvedPath }
  | { kind: "unlisted"; value: UnlistedLinkIdentity & { requested: string } }
> {
  const parent = await canonicalizeForContainment(path.dirname(probe));
  if (parent.kind === "unresolved") {
    return { kind: "unresolved", value: { requested, frontier: parent } };
  }
  const entry = path.join(parent.path, path.basename(probe));
  try {
    const stat = await fs.lstat(entry, { bigint: true }).catch((error: unknown) => {
      if (isMissingPathError(error)) {
        return undefined;
      }
      throw error;
    });
    const captured: EntryCapture = stat
      ? await captureExistingEntry(entry, stat)
      : { kind: "captured", value: { parent: path.dirname(entry), entry, stat } };
    if (captured.kind === "unlisted") {
      return { kind: "unlisted", value: { requested, ...captured.value } };
    }
    return { kind: "captured", value: { requested, ...captured.value } };
  } catch (error) {
    if (error instanceof CleanupPathIdentityError) {
      throw new CleanupPathIdentityError(verificationMessage(requested), { cause: error });
    }
    return {
      kind: "unresolved",
      value: {
        requested,
        frontier: { kind: "unresolved", reason: "unreadable", prefix: entry },
        lastResolvedParent: path.dirname(entry),
        error,
      },
    };
  }
}

export async function captureCleanupPath(target: string): Promise<CleanupPathEntry> {
  const requested = path.isAbsolute(target) ? target : `${process.cwd()}${path.sep}${target}`;
  const result = await inspectPath(requested);
  if (result.kind !== "captured") {
    throw new Error(verificationMessage(target), {
      cause: result.kind === "unresolved" ? result.value.error : undefined,
    });
  }
  return result.value;
}

export async function collectCleanupPathDependencies(targets: readonly string[]) {
  const inputs = [];
  for (const input of targets) {
    const requested = path.isAbsolute(input) ? input : `${process.cwd()}${path.sep}${input}`;
    const entries = new Map<string, CleanupPathEntry>();
    const unresolved: CleanupPathUnresolved[] = [];
    const links: CleanupPathLink[] = [];
    const followedLinks = new Set<string>();
    const cyclicLinks = new Set<string>();
    const pending: { target: string; via?: CleanupPathLink; chain: readonly string[] }[] = [
      { target: requested, chain: [] },
    ];
    for (const task of pending) {
      const ancestors = [];
      for (let current = task.target; ; current = path.dirname(current)) {
        ancestors.push(current);
        if (current === path.dirname(current)) {
          break;
        }
      }
      let via = task.via;
      let chain = task.chain;
      // Enumerate every spelling's ancestors, even after a tail fails. Only
      // following a link is deduplicated; raw pivots before ".." still matter.
      for (const current of ancestors.toReversed()) {
        // Capture a link itself before expanding descendants so its identity
        // can close a cycle even when its target contains that same link.
        const probe =
          via && current.startsWith(`${via.requested}${path.sep}`)
            ? `${via.target}${current.slice(via.requested.length)}`
            : current;
        const captured = await inspectPath(current, probe);
        if (captured.kind === "unresolved") {
          unresolved.push({
            ...captured.value,
            target: probe,
            rawSuffix: captured.value.lastResolvedParent
              ? ""
              : probe.startsWith(captured.value.frontier.prefix)
                ? probe.slice(captured.value.frontier.prefix.length)
                : probe,
            via,
          });
          continue;
        }
        if (captured.kind === "captured") {
          entries.set(current, captured.value);
          if (!captured.value.stat?.isSymbolicLink()) {
            continue;
          }
        }
        const identity = captured.value;
        try {
          const rawTarget =
            captured.kind === "unlisted"
              ? captured.value.rawTarget
              : await fs.readlink(captured.value.entry);
          const target = path.isAbsolute(rawTarget)
            ? rawTarget
            : `${identity.parent}${path.sep}${rawTarget}`;
          const link: CleanupPathLink =
            captured.kind === "unlisted"
              ? { ...captured.value, kind: "unlisted", rawTarget, target, cycle: false }
              : {
                  kind: "named",
                  requested: current,
                  entry: captured.value.entry,
                  rawTarget,
                  target,
                  cycle: false,
                };
          const linkKey = linkTraversalKey(link);
          const cycleStart = chain.indexOf(linkKey);
          const cycle = cycleStart >= 0;
          if (cycle) {
            for (const entry of chain.slice(cycleStart)) {
              cyclicLinks.add(entry);
            }
          }
          link.cycle = cycle;
          via = link;
          links.push(via);
          if (!cycle && !followedLinks.has(linkKey)) {
            followedLinks.add(linkKey);
            chain = chain.concat(linkKey);
            pending.push({ target, via, chain });
          }
        } catch (error) {
          if (captured.kind === "unlisted") {
            throw error;
          }
          unresolved.push({
            requested: current,
            frontier: { kind: "unresolved", reason: "unreadable", prefix: captured.value.entry },
            lastResolvedParent: identity.parent,
            target: probe,
            rawSuffix: "",
            via,
            error,
          });
        }
      }
    }
    for (const link of links) {
      link.cycle = cyclicLinks.has(linkTraversalKey(link));
    }
    inputs.push({
      requested,
      resolution: await canonicalizeForContainment(requested),
      entries: [...entries.values()],
      links,
      unresolved,
    });
  }
  return {
    inputs,
    entries: inputs.flatMap((input) => input.entries),
    unresolved: inputs.flatMap((input) => input.unresolved),
  };
}

export function isUnsafeRemovalTarget(target: string): boolean {
  if (!target.trim()) {
    return true;
  }
  const resolved = path.resolve(target);
  const root = path.parse(resolved).root;
  if (resolved === root) {
    return true;
  }
  const home = resolveHomeDir();
  return (
    Boolean(home && resolved === path.resolve(home)) ||
    isPathInside(resolved, path.resolve(process.cwd()))
  );
}

export async function existingPaths(paths: readonly string[]): Promise<string[]> {
  const existing: string[] = [];
  for (const target of paths) {
    if (!target?.trim()) {
      continue;
    }
    const resolved = path.resolve(target);
    try {
      await fs.lstat(resolved);
      existing.push(resolved);
    } catch (error) {
      if (!isMissingPathError(error)) {
        throw error;
      }
      // Missing workspaces do not need preservation during destructive cleanup.
    }
  }
  return existing;
}
