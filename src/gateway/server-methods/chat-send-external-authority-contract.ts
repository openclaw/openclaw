import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-operator-authority.types.js";
import {
  createCronCreatorAuthorityCapability,
  runWithCronCreatorAuthorityCapability,
} from "../../agents/cron-creator-authority-context.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import type { CronCreatorAuthorityCapability } from "../cron-creator-authority-grant.types.js";
import { resolveGatewayChatCronCreatorAuthorityAdmission } from "./cron-creator-authority-admission.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

export type ChatSendExternalAdmissionParams = {
  runId: string;
  sessionKey: string;
  spawnedBy?: string;
  isUncontrolledDashboardChild?: boolean;
  client: GatewayRequestHandlerOptions["client"];
  inputProvenance?: InputProvenance;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  hasExplicitOrigin: boolean;
  hasRestoredCronContinuation: boolean;
  isIncognitoEntry: boolean;
  isSystemGenerated: boolean;
  turnKind: "btw" | "main";
};

export type ChatSendExternalAuthorityAdmission = {
  resolve(params: ChatSendExternalAdmissionParams): CronCreatorAuthorityCapability | undefined;
  allowsDashboardReads(params: ChatSendExternalAdmissionParams): boolean;
  run<T>(capability: CronCreatorAuthorityCapability, run: () => T, signal?: AbortSignal): T;
};

export function chatCronAdmission(
  template: boolean,
  allowsDashboardReads: ChatSendExternalAuthorityAdmission["allowsDashboardReads"] = () => false,
): ChatSendExternalAuthorityAdmission {
  return {
    allowsDashboardReads,
    run: runWithCronCreatorAuthorityCapability,
    resolve(params) {
      const a = resolveGatewayChatCronCreatorAuthorityAdmission(params, template);
      return (
        a &&
        createCronCreatorAuthorityCapability(
          a.runId,
          a.callerOrigin,
          a.managementEntitlement,
          a.isCurrent,
          undefined,
          a.callerScopedCreation,
          a,
        )
      );
    },
  };
}
