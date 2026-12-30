import type { CyberAccessProgram } from "../../packages/gateway-protocol/src/schema/sessions-row.js";
import type { AccessProgramFallback } from "../shared/access-program-notice.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

const fallbacks = resolveGlobalSingleton(
  Symbol.for("openclaw.preparedAccessProgramFallbacks"),
  () => new WeakMap<object, AccessProgramFallback>(),
);

export function recordAccessProgramFallback(
  target: object,
  previous: CyberAccessProgram,
  program: CyberAccessProgram,
): void {
  const original = fallbacks.get(target)?.previous ?? previous;
  if (original === program) {
    fallbacks.delete(target);
  } else {
    fallbacks.set(target, { previous: original, program });
  }
}

export function readAccessProgramFallback(
  target: object | undefined,
): AccessProgramFallback | undefined {
  return target ? fallbacks.get(target) : undefined;
}
