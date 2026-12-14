import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

const text = z.string().min(1).max(4096);
const absolutePath = text.refine((value) => path.isAbsolute(value));
const revision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const binding = {
  runId: z.uuid(),
  stateDir: absolutePath,
  configPath: absolutePath,
  profile: z
    .string()
    .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/iu)
    .nullable(),
};
const linuxIdentity = z.strictObject({
  ...binding,
  platform: z.literal("linux"),
  scope: z.enum(["user", "system"]),
  unitName: text,
});
const RecoveryNativeIdentitySchema = z.discriminatedUnion("platform", [
  z.strictObject({ ...binding, platform: z.literal("win32"), taskName: text }),
  z.strictObject({ ...binding, platform: z.literal("darwin"), domain: text, label: text }),
  z.discriminatedUnion("scope", [
    linuxIdentity.extend({ scope: z.literal("user"), uid: revision }),
    linuxIdentity.extend({ scope: z.literal("system") }),
  ]),
]);
const RecoveryNativeFactsSchema = z
  .strictObject({
    exists: z.boolean(),
    enabled: z.boolean().nullable(),
    loaded: z.boolean(),
    stopped: z.boolean(),
  })
  .refine((facts) =>
    facts.exists
      ? facts.enabled !== null && (facts.loaded || facts.stopped)
      : facts.enabled === null && !facts.loaded && facts.stopped,
  );
const RecoveryNativeActionSchema = z.enum(["suppress", "stop", "restore", "enable-for-start"]);
const effect = z.strictObject({
  effectId: z.uuid(),
  action: RecoveryNativeActionSchema,
  before: RecoveryNativeFactsSchema,
  after: RecoveryNativeFactsSchema,
  state: z.enum(["intent", "observed", "not-applied", "reconciled"]),
  reconciledStop: z.strictObject({ facts: RecoveryNativeFactsSchema, revision }).optional(),
  intentRevision: revision,
  observedRevision: revision.optional(),
});
export const RecoveryNativeManagerSchema = z
  .strictObject({
    identity: RecoveryNativeIdentitySchema,
    original: RecoveryNativeFactsSchema,
    boundAtRevision: revision,
    effects: z.array(effect).max(128),
  })
  .superRefine((manager, ctx) => {
    let last = manager.boundAtRevision;
    const ids = new Set<string>();
    let previous = manager.original;
    for (const [index, entry] of manager.effects.entries()) {
      if (
        !isDeepStrictEqual(entry.before, previous) ||
        ids.has(entry.effectId) ||
        (entry.state === "not-applied" && isDeepStrictEqual(entry.before, entry.after)) ||
        entry.intentRevision <= last ||
        (entry.state === "intent"
          ? entry.observedRevision !== undefined || index !== manager.effects.length - 1
          : entry.state === "reconciled"
            ? entry.observedRevision !== undefined || !entry.reconciledStop
            : entry.observedRevision === undefined ||
              entry.observedRevision <= entry.intentRevision) ||
        (entry.reconciledStop !== undefined &&
          ((entry.state !== "reconciled" && entry.state !== "observed") ||
            entry.reconciledStop.revision <= (entry.observedRevision ?? entry.intentRevision) ||
            manager.identity.platform !== "linux" ||
            entry.action !== "suppress" ||
            !entry.before.exists ||
            !entry.before.loaded ||
            entry.before.enabled !== true ||
            entry.before.stopped ||
            !isDeepStrictEqual(entry.after, { ...entry.before, enabled: false }) ||
            !isDeepStrictEqual(entry.reconciledStop.facts, { ...entry.after, stopped: true }))) ||
        !validNativeTransition(
          entry.action,
          entry.before,
          entry.after,
          manager.original,
          manager.identity.platform,
        )
      ) {
        ctx.addIssue({ code: "custom", message: "Invalid native manager effect history" });
      }
      ids.add(entry.effectId);
      previous =
        entry.reconciledStop?.facts ?? (entry.state === "not-applied" ? entry.before : entry.after);
      last = entry.reconciledStop?.revision ?? entry.observedRevision ?? entry.intentRevision;
    }
  });
type UpdateRecoveryNativeIdentity = z.infer<typeof RecoveryNativeIdentitySchema>;
type UpdateRecoveryNativeFacts = z.infer<typeof RecoveryNativeFactsSchema>;
type UpdateRecoveryNativeAction = z.infer<typeof RecoveryNativeActionSchema>;

function validNativeTransition(
  action: UpdateRecoveryNativeAction,
  before: UpdateRecoveryNativeFacts,
  after: UpdateRecoveryNativeFacts,
  original: UpdateRecoveryNativeFacts,
  platform: UpdateRecoveryNativeIdentity["platform"],
): boolean {
  if (action === "enable-for-start") {
    return (
      (platform === "win32" || platform === "darwin") &&
      original.exists &&
      original.loaded &&
      !original.stopped &&
      original.enabled === false &&
      before.exists &&
      before.stopped &&
      before.enabled === false &&
      isDeepStrictEqual(after, { ...before, enabled: true })
    );
  }
  if (action === "restore") {
    if (!before.exists || !original.exists) {
      return isDeepStrictEqual(after, original);
    }
    return (
      isDeepStrictEqual(after, { ...before, enabled: original.enabled }) ||
      isDeepStrictEqual(after, { ...before, loaded: original.loaded, stopped: original.stopped })
    );
  }
  if (!before.exists || !after.exists) {
    return isDeepStrictEqual(before, after);
  }
  return action === "suppress"
    ? after.enabled === false && before.loaded === after.loaded && before.stopped === after.stopped
    : after.stopped && after.enabled === before.enabled && (!after.loaded || before.loaded);
}

export function currentUpdateRecoveryNativeFacts(
  manager: z.infer<typeof RecoveryNativeManagerSchema>,
): UpdateRecoveryNativeFacts {
  const last = manager.effects.at(-1);
  return (
    last?.reconciledStop?.facts ??
    (last?.state === "not-applied" ? last.before : (last?.after ?? manager.original))
  );
}

export function isRecoverablePreparationNative(
  manager: z.infer<typeof RecoveryNativeManagerSchema>,
): boolean {
  const { original, effects } = manager;
  if (effects.length === 0) {
    return true;
  }
  const [stop, restore] = effects;
  return (
    original.exists &&
    original.enabled === true &&
    original.loaded &&
    !original.stopped &&
    effects.length === 2 &&
    stop?.action === "stop" &&
    isDeepStrictEqual(stop.before, original) &&
    isDeepStrictEqual(stop.after, {
      ...original,
      stopped: true,
      loaded: manager.identity.platform !== "darwin",
    }) &&
    stop.state === "observed" &&
    restore?.action === "restore" &&
    restore.state === "observed" &&
    isDeepStrictEqual(restore.before, stop.after) &&
    isDeepStrictEqual(restore.after, original)
  );
}
