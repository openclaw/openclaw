import { isAbortError, racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { hasErrnoCode } from "../infra/errno.js";
import type { InstalledSkill } from "./installed-skill-catalog.js";

type ResolveCatalog = (signal?: AbortSignal, name?: string) => Promise<readonly InstalledSkill[]>;
type Catalog = readonly Pick<InstalledSkill, "name" | "description" | "location">[];
const deferredCatalogs = new WeakMap<Catalog, ResolveCatalog>();

export function getDeferredSkillCatalog(skills: Catalog) {
  return deferredCatalogs.get(skills);
}

export function bindDeferredSkillCatalog(params: {
  skills: readonly InstalledSkill[];
  starting: readonly string[];
  start: (signal?: AbortSignal) => Promise<void>;
  load: () => Promise<readonly InstalledSkill[]>;
  assertCurrent?: () => void;
}) {
  const { skills, start, assertCurrent } = params;
  const pending = new Set(params.starting);
  for (const skill of skills) {
    pending.delete(skill.name);
  }
  if (!pending.size) {
    return;
  }
  const folded = new Set(Array.from(pending, (name) => name.toLowerCase()));
  let prepared: Promise<readonly InstalledSkill[]> | undefined;
  deferredCatalogs.set(skills, async (signal, name) => {
    signal?.throwIfAborted();
    assertCurrent?.();
    if (
      name !== undefined &&
      (!folded.has(name.toLowerCase()) || skills.some((skill) => skill.name === name))
    ) {
      return skills;
    }
    try {
      await start(signal);
      signal?.throwIfAborted();
      assertCurrent?.();
      prepared ??= params
        .load()
        .then((ready) => [...skills, ...ready.filter((skill) => pending.has(skill.name))]);
      const catalog = await racePromiseWithAbortSignal(
        prepared,
        signal,
        (aborted) => aborted.reason,
      );
      signal?.throwIfAborted();
      assertCurrent?.();
      return catalog;
    } catch (error) {
      signal?.throwIfAborted();
      assertCurrent?.();
      if (
        name !== undefined ||
        !skills.length ||
        isAbortError(error) ||
        hasErrnoCode(error, "GATEWAY_STATE_OWNER_REQUIRED")
      ) {
        throw error;
      }
      return skills;
    }
  });
}
