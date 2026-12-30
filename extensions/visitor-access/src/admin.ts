import { getGatewayRequestAuthorityV1 } from "openclaw/plugin-sdk/gateway-request-authority";
import { z } from "zod";
import type { OpenClawPluginApi } from "../api.js";
import type { VisitorAccessConfig } from "./config.js";
import { VisitorAccessError, VisitorMutationRejected } from "./errors.js";
import { visitorRuntimeStore, type VisitorRuntime } from "./runtime.js";
import { grantIdSchema } from "./visitor-input.js";
import type { VisitorInventoryDetails } from "./visitor-list.js";
import { visitorStopRecovery } from "./visitors.js";

type Limits = Pick<VisitorAccessConfig, "maxVisitors" | "defaultTtlDays">;
export type VisitorInventory = VisitorInventoryDetails & Limits;
const cancellation = z.strictObject({ grantId: grantIdSchema });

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
              includeSignInStatus: false,
            });
            respond(true, { ...details, ...readLimits() } satisfies VisitorInventory);
          } else if (operation === "revoke") {
            const input = cancellation.safeParse(params);
            if (!input.success) {
              throw new VisitorAccessError("Select one invitation to revoke.");
            }
            const { details } = await service.revoke(input.data, assertCurrent);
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
          respond(false, undefined, {
            code: cause instanceof VisitorAccessError ? "INVALID_REQUEST" : "UNAVAILABLE",
            message: runtime.errorText(error),
            ...(rejected ? { details: { mutationAccepted: false } } : {}),
          });
        }
      },
      { scope: "operator.admin" },
    );
  }
}
