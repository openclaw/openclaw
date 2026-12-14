import type { BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { normalizeWindowsPathForComparison } from "@openclaw/fs-safe/path";
import { isMissingPathError } from "../infra/errors.js";
import { canonicalizeForContainment, type ContainmentPath } from "../infra/path-containment.js";
import { shortenHomeInString } from "../utils.js";

export type CleanupPathEntry = {
  requested: string;
  parent: string;
  entry: string;
  stat?: BigIntStats;
};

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

function linkEntryKey(entry: string): string {
  return process.platform === "win32" ? normalizeWindowsPathForComparison(entry) : entry;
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
    return { kind: "captured", value: { requested, parent: parent.path, entry, stat } };
  } catch (error) {
    return {
      kind: "unresolved",
      value: {
        requested,
        frontier: { kind: "unresolved", reason: "unreadable", prefix: entry },
        lastResolvedParent: parent.path,
        error,
      },
    };
  }
}

export async function captureCleanupPath(target: string): Promise<CleanupPathEntry> {
  const requested = path.isAbsolute(target) ? target : `${process.cwd()}${path.sep}${target}`;
  const result = await inspectPath(requested);
  if (result.kind === "unresolved") {
    throw new Error(
      `Cannot verify ${shortenHomeInString(target)} before cleanup. Restore access or repair its links, then retry.`,
      { cause: result.value.error },
    );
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
          const linkKey = linkEntryKey(identity.entry);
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
      link.cycle = cyclicLinks.has(linkEntryKey(link.entry));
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
