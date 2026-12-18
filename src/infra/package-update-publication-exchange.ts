import fsp from "node:fs/promises";
import path from "node:path";
import { requireDirectorySync, syncDirectory } from "./directory-durability.js";
import { packageActivationIdentityOrAbsent as entryIdentity } from "./package-update-activation-custody.js";
import type {
  PackageActivationIntent,
  PackageActivationPhase,
  PackageActivationRecord,
} from "./package-update-activation-journal.js";
import type { PackageIntegrityFingerprint } from "./package-update-integrity.js";
import { exchangePaths, supportsPathExchange, type PathExchangeResult } from "./path-exchange.js";

export function publicationExchange<Observed extends { selected: "previous" | "candidate" | null }>(
  anchor: string,
  read: () => PackageActivationRecord,
  assertCurrent: () => void,
  transition: (phase: PackageActivationPhase, intent: PackageActivationIntent) => void,
  inspect: (contents: "staged" | "none") => Promise<Observed>,
) {
  let outcome: PathExchangeResult | undefined;
  const previous = path.join(anchor, "previous");
  const candidate = path.join(anchor, "candidate");
  const observe = () => {
    const { descriptor, intent } = read();
    const live = descriptor.authority.installKey;
    const installed = entryIdentity(live, true) === descriptor.previous.identity;
    const waiting = (name: string, other: string) =>
      installed &&
      entryIdentity(name, true) === descriptor.candidate.identity &&
      entryIdentity(other, true) === null;
    return {
      live,
      descriptor,
      staged: waiting(candidate, previous),
      waiting: intent?.kind === "publish" && waiting(previous, candidate),
    };
  };
  const persistReturn = async () => {
    assertCurrent();
    requireDirectorySync(await syncDirectory(anchor), "Package exchange candidate");
  };
  return {
    outcome: () => outcome,
    async restore(): Promise<void> {
      if (!observe().waiting) {
        return;
      }
      assertCurrent();
      await fsp.rename(previous, candidate);
      if (entryIdentity(candidate, true) === read().descriptor.previous.identity) {
        await fsp.rename(candidate, previous);
      }
      await persistReturn();
    },
    async publish(
      resume: boolean,
      observed: Observed,
      onDisplaced?: (
        previous: PackageIntegrityFingerprint,
        copied: boolean,
      ) => void | Promise<void>,
    ): Promise<Observed | undefined> {
      if (resume || observed.selected !== "previous" || !supportsPathExchange()) {
        return undefined;
      }
      await inspect("staged");
      transition("publishing", { kind: "publish" });
      const { live, descriptor, staged } = observe();
      if (!staged) {
        throw new Error("Package exchange preimage changed.");
      }
      await fsp.rename(candidate, previous);
      assertCurrent();
      outcome = await exchangePaths(previous, live);
      if (outcome.status === "unavailable") {
        await fsp.rename(previous, candidate);
        await persistReturn();
        return undefined;
      }
      for (const directory of [anchor, path.dirname(live)]) {
        assertCurrent();
        requireDirectorySync(await syncDirectory(directory), "Package exchange");
      }
      const published = await inspect("none");
      await onDisplaced?.(descriptor.previous, false);
      return published;
    },
  };
}
