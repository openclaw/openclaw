import type { BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { isMissingPathError } from "../infra/errors.js";
import { canonicalizeForContainment, type ContainmentPath } from "../infra/path-containment.js";
import { shortenHomeInString } from "../utils.js";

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

type CleanupPathLink = {
  requested: string;
  entry: string;
  rawTarget: string;
  target: string;
  cycle: boolean;
};

type UnresolvedPath = {
  requested: string;
  frontier: ContainmentPath & { kind: "unresolved" };
  lastResolvedParent?: string;
  error?: unknown;
};

export type CleanupPathUnresolved = UnresolvedPath & {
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

async function captureExistingEntry(entry: string, before: BigIntStats) {
  assertKnownIdentity(before);
  const parent = path.dirname(entry);
  if (parent === entry) {
    return { parent, entry, stat: before };
  }
  const parentBefore = await fs.lstat(parent, { bigint: true });
  assertKnownIdentity(parentBefore);
  if (!parentBefore.isDirectory()) {
    throw new CleanupPathIdentityError("Cleanup path parent is no longer a real directory.");
  }
  let selected = entry;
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
    const names = await fs.readdir(parent);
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
  return { parent: path.dirname(selected), entry: selected, stat: originalAfter };
}

async function inspectPath(
  requested: string,
  probe = requested,
): Promise<
  { kind: "captured"; value: CleanupPathEntry } | { kind: "unresolved"; value: UnresolvedPath }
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
    const captured = stat
      ? await captureExistingEntry(entry, stat)
      : { parent: path.dirname(entry), entry, stat };
    return { kind: "captured", value: { requested, ...captured } };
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
  if (result.kind === "unresolved") {
    throw new Error(verificationMessage(target), { cause: result.value.error });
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
        const identity = captured.value;
        entries.set(current, identity);
        if (!identity.stat?.isSymbolicLink()) {
          continue;
        }
        try {
          const rawTarget = await fs.readlink(identity.entry);
          const target = path.isAbsolute(rawTarget)
            ? rawTarget
            : `${identity.parent}${path.sep}${rawTarget}`;
          const linkKey = identity.entry;
          const cycleStart = chain.indexOf(linkKey);
          const cycle = cycleStart >= 0;
          if (cycle) {
            for (const entry of chain.slice(cycleStart)) {
              cyclicLinks.add(entry);
            }
          }
          via = {
            requested: current,
            entry: identity.entry,
            rawTarget,
            target,
            cycle,
          };
          links.push(via);
          if (!cycle && !followedLinks.has(linkKey)) {
            followedLinks.add(linkKey);
            chain = chain.concat(linkKey);
            pending.push({ target, via, chain });
          }
        } catch (error) {
          unresolved.push({
            requested: current,
            frontier: { kind: "unresolved", reason: "unreadable", prefix: identity.entry },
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
      link.cycle = cyclicLinks.has(link.entry);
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
