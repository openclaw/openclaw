import { getGatewayRequestAuthorityV1 } from "openclaw/plugin-sdk/gateway-request-authority";
import type { OpenClawPluginApi } from "../api.js";
import type { VisitorAccessConfig } from "./config.js";
import {
  VisitorAccessError,
  VisitorAmbiguousGrantError,
  VisitorMutationRejected,
  VisitorStaleGrantError,
} from "./errors.js";
import { visitorRuntimeStore, type VisitorRuntime } from "./runtime.js";
import { invitationSelectionSchema } from "./visitor-input.js";
import type { VisitorInventoryDetails } from "./visitor-list.js";
import { visitorStopRecovery } from "./visitors.js";

type Limits = Pick<VisitorAccessConfig, "maxVisitors" | "defaultTtlDays">;
export type VisitorInventory = VisitorInventoryDetails & Limits;

export function registerVisitorAdmin(
  api: Pick<OpenClawPluginApi, "registerGatewayMethod">,
  runtime: VisitorRuntime,
  readLimits: () => Limits,
) {
  for (const operation of ["list", "invite", "renew", "revoke"] as const) {
    api.registerGatewayMethod(
      `visitor-access.admin.${operation}`,
      async ({ params, respond }) => {
        const authority = getGatewayRequestAuthorityV1();
        if (!authority?.scopes.includes("operator.admin")) {
          respond(false, undefined, {
            code: "FORBIDDEN",
            message: "Administrator access required.",
          });
          return;
        }
        if (visitorRuntimeStore.tryGetRuntime() !== runtime) {
          respond(false, undefined, {
            code: "UNAVAILABLE",
            message: "Visitor Access is not running. Refresh when the service is ready.",
          });
          return;
        }
        const { service } = runtime;
        const assertCurrent = () => authority.assertCurrent();
        try {
          assertCurrent();
          if (operation === "list") {
            const { details } = await service.list(assertCurrent, params, {
              includeInvitationLogin: true,
              includeExpiryStatus: true,
              includeSignInStatus: false,
            });
            respond(true, { ...details, ...readLimits() } satisfies VisitorInventory);
          } else if (operation === "revoke") {
            const input = invitationSelectionSchema.safeParse(params);
            if (!input.success) {
              throw new VisitorMutationRejected(
                new VisitorAccessError("Select one invitation to revoke."),
              );
            }
            const { details } = await service.revoke(
              { grantId: input.data.grantId },
              assertCurrent,
              input.data.selectedRecipient,
            );
            respond(true, {
              outcome: details.outcome,
              stop: details.stop.status,
              ...(details.stop.status === "unconfirmed"
                ? { recovery: visitorStopRecovery(details.stop).trim() }
                : {}),
            });
          } else {
            const { details } = await service.invite(
              params,
              {
                invitedBy: await runtime.readInviter(),
                signInUrl: runtime.readSignInUrl(),
                assertCurrent,
              },
              operation,
              { includeSignInStatus: false, preserveInviterOnRenewal: true },
            );
            respond(true, details);
          }
        } catch (error) {
          const rejected = error instanceof VisitorMutationRejected;
          const cause = rejected ? error.cause : error;
          const ambiguous = rejected && cause instanceof VisitorAmbiguousGrantError;
          const stale = rejected && cause instanceof VisitorStaleGrantError;
          const recovery =
            operation === "revoke"
              ? "Use a unique invitation ID to cancel one invitation. For an email target, use visitor_revoke with its explicit email; it does not expand to the profile. A linked GitHub login can revoke other email invitations and stop their work, so it is not an exact fallback. Resolve the ID ambiguity before canceling one GitHub invitation."
              : "Choose Invite visitor and enter the exact email or GitHub account to renew one recipient.";
          respond(false, undefined, {
            code: cause instanceof VisitorAccessError ? "INVALID_REQUEST" : "UNAVAILABLE",
            message: ambiguous
              ? "Multiple invitations have that grantId. No changes were made. " + recovery
              : stale
                ? "No changes were made. " + runtime.errorText(error)
                : runtime.errorText(error),
            ...(rejected
              ? {
                  details: {
                    mutationAccepted: false,
                    ...(ambiguous
                      ? { reason: "ambiguous_grant" }
                      : stale
                        ? { reason: "stale_grant" }
                        : {}),
                  },
                }
              : {}),
          });
        }
      },
      { scope: "operator.admin" },
    );
  }
}
