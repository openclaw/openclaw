import type { OpenClawConfig } from "../config/types.openclaw.js";
import { decideTurnGrant } from "../gateway/operator-admission.js";
import { prepareGatewayContextBindingOwner } from "../plugins/runtime/gateway-context-binding-owner.js";
import {
  createAdmittedRunOperatorAuthority,
  type AdmittedRunContext,
  type AdmittedRunOperatorAuthority,
  type PreparedAgentRunAdmission,
} from "./admitted-run-context.js";
import { createOperationalRunInstanceRef } from "./operational-run-instance.js";

const diagnosticFixtureContexts = new WeakSet<AdmittedRunContext>();

/** Fixtures below the identity owner issue opaque grants unless they bind a real profile. */
export function createTestOperatorAuthority(
  source: Omit<AdmittedRunOperatorAuthority, "canonicalIdentity" | "grant"> &
    Partial<Pick<AdmittedRunOperatorAuthority, "canonicalIdentity" | "grant">>,
): AdmittedRunOperatorAuthority {
  return createAdmittedRunOperatorAuthority({
    canonicalIdentity: null,
    grant: decideTurnGrant(source.scopes),
    ...source,
  });
}

export const createTestAdminAuthority = () =>
  createTestOperatorAuthority({ profileId: "admin", scopes: ["operator.admin"] });

/** Explicit no-audit carrier for fixtures that enter below the admission owner. */
export function createTestAdmittedRunContext(runId: string): AdmittedRunContext {
  const context = Object.freeze(
    prepareGatewayContextBindingOwner({
      operationalRunInstance: createOperationalRunInstanceRef(runId),
    }),
  );
  diagnosticFixtureContexts.add(context);
  return context;
}

/** Owns real admission for diagnostic fixtures, never renewing supplied or revoked authority. */
export async function withTestRunAdmission<T>(
  params: {
    admittedRunContext: AdmittedRunContext;
    runId: string;
    agentId?: string;
    config?: OpenClawConfig;
  },
  run: (context: AdmittedRunContext) => Promise<T>,
): Promise<T> {
  if (!diagnosticFixtureContexts.has(params.admittedRunContext)) {
    return await run(params.admittedRunContext);
  }
  const { prepareSystemAgentRunAdmission } = await import("./admitted-run-context.js");
  const admission = prepareSystemAgentRunAdmission(
    params.config ?? {},
    params.runId,
    params.agentId ?? "test",
    "prepared-run-fixture",
  );
  try {
    return await run(await admission.admit("embedded"));
  } finally {
    admission.close();
  }
}

/** Explicit prepared-owner seam for tests that exercise post-selection admission. */
export function createTestPreparedRunAdmission(runId: string): PreparedAgentRunAdmission {
  const admitted = createTestAdmittedRunContext(runId);
  return Object.freeze({
    operationalRunInstance: admitted.operationalRunInstance,
    admit: async () => admitted,
    assertSourceCurrent: () => {},
    assertCurrent: () => {},
    close: () => {},
  });
}

export function withTestAdmittedRunContext<T extends { runId: string }>(
  params: T,
): T & { admittedRunContext: AdmittedRunContext } {
  return {
    ...params,
    admittedRunContext: createTestAdmittedRunContext(params.runId),
  };
}

/** Exercises the real post-selection admission boundary without enabling audit collection. */
export function wrapRunWithTestPreparedAdmission<P extends { runId: string; agentId?: string }, R>(
  run: (params: P) => Promise<R>,
): (params: Omit<P, "admittedRunContext" | "preparedRunAdmission">) => Promise<R> {
  return async (params) => {
    // Fixtures reset modules before loading runners; authority must use that same
    // module instance and remain owned until the complete runner call settles.
    const { prepareSystemAgentRunAdmission } = await import("./admitted-run-context.js");
    const admission = prepareSystemAgentRunAdmission(
      {},
      params.runId,
      params.agentId ?? "test",
      "runner-fixture",
    );
    try {
      return await run({ ...params, preparedRunAdmission: admission } as unknown as P);
    } finally {
      admission.close();
    }
  };
}
