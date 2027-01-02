import { ensureAgentWorkspace } from "../../agents/workspace.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

type PluginWorkspaceParams = Omit<
  NonNullable<Parameters<typeof ensureAgentWorkspace>[0]>,
  "guard"
> & {
  guard?: { assertHost?: () => void };
  /** @deprecated Runs before dispatch. Use SQL-free guard.assertHost for live commit authority. Removal is pending until published plugins have migrated. */
  beforePersistentApply?: () => void;
};

export function ensurePluginAgentWorkspace(params?: PluginWorkspaceParams) {
  const legacy = params?.beforePersistentApply;
  const assertHost = params?.guard?.assertHost;
  if (!legacy) {
    return ensureAgentWorkspace(params);
  }
  let refusal: { error: unknown } | undefined;
  const check = (assertAllowed?: () => void) => {
    if (refusal) {
      throw refusal.error;
    }
    try {
      assertAllowed?.();
    } catch (error) {
      refusal = { error };
      throw error;
    }
  };
  resolveGlobalSingleton(Symbol.for("openclaw.workspaceGuardDeprecation"), () => {
    process.emitWarning(
      "ensureAgentWorkspace.beforePersistentApply runs before dispatch; synchronous OpenClaw DB access in this callback is deprecated. Await owner preparation and use SQL-free guard.assertHost for live revocation at commit. Please migrate; removal is pending until published plugins have migrated.",
      { code: "DEP_WORKSPACE_MUTATION_GUARD", type: "DeprecationWarning" },
    );
    return true;
  });
  return ensureAgentWorkspace({
    ...params,
    guard: {
      assertHost: () => check(assertHost),
      beforeLegacyApply: () => check(legacy),
    },
  });
}
