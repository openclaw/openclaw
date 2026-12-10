import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { z } from "zod";
import { ApprovalNotifier } from "./autofill-approval-notice.js";
import { BrowserAutofillExtension, autofillBrowserGuidance } from "./autofill-browser.js";
import { AutofillChecks, type ConnectCheck } from "./autofill-checks.js";
import { AutofillConnectCards } from "./autofill-connect-cards.js";
import type { AutofillAuthority } from "./autofill-contract.js";
import { isAgenticAutofillEnabled } from "./autofill-input.js";
import { autofillClock } from "./autofill-poll.js";
import { AutofillError, AutofillRelayClient } from "./autofill-relay.js";
import {
  AutofillService,
  type AutofillConnection,
  type AutofillRequest,
} from "./autofill-service.js";
import { createAutofillTool } from "./autofill-tool.js";

type GatewayOptions = Parameters<Parameters<OpenClawPluginApi["registerGatewayMethod"]>[1]>[0];

// Core admits session-scoped methods only at operator.write; the handler itself
// still requires a real Control UI client holding operator.admin.
const cardAccess = { mode: "write", requiredTool: "onepassword_autofill" } as const;

/** Private card hydration belongs only to a current, real Control UI admin with session access. */
function controlUiAuthority(options: GatewayOptions) {
  return {
    signal: options.signal,
    assertCurrent() {
      options.signal?.throwIfAborted();
      // Never hydrate for a synthetic agent RPC, even when it inherits administrator scopes.
      if (
        !options.client?.internal?.authenticatedControlUi ||
        options.client.internal.syntheticClient ||
        options.client.invalidated ||
        options.hasCurrentClientAuthority?.() !== true ||
        !options.client.connect.scopes?.includes("operator.admin") ||
        !options.sessionAccessAuthority
      ) {
        throw new AutofillError("gatewayOwnerRequired");
      }
      options.sessionAccessAuthority.assertCurrent();
    },
  };
}

/** Compose the Gateway-owned preview, without opening state in CLI child processes. */
export function registerAutofill(api: OpenClawPluginApi, resolveConfig: () => unknown): void {
  if (!isAgenticAutofillEnabled(api.pluginConfig)) {
    return;
  }
  const config = z
    .object({
      agenticAutofill: z.object({
        extensionPath: z.string().trim().min(1).optional(),
        browserProfile: z.string().trim().min(1).optional(),
      }),
    })
    .parse(api.pluginConfig).agenticAutofill;
  const extension = new BrowserAutofillExtension({
    ...config,
    warn: (message) => api.logger.warn(message),
  });
  const service = new AutofillService({
    stores: {
      connections: api.runtime.state.openKeyedStoreV2<AutofillConnection>({
        namespace: "autofill-connections",
        retention: "retained",
      }),
      requests: api.runtime.state.openKeyedStoreV2<AutofillRequest>({
        namespace: "autofill-requests",
        retention: "retained",
      }),
    },
    relay: new AutofillRelayClient(),
    extension,
    assertEnabled() {
      if (!isAgenticAutofillEnabled(resolveConfig())) {
        throw new AutofillError("autofillDisabled");
      }
    },
  });
  const cards = new AutofillConnectCards(autofillClock);
  const notifier = new ApprovalNotifier(api.runtime.system, (message) => api.logger.warn(message));
  const connects = api.runtime.state.openKeyedStoreV2<ConnectCheck>({
    namespace: "autofill-connect-checks",
    maxEntries: 64,
    overflowPolicy: "evict-oldest",
  });
  let checks: AutofillChecks | undefined;
  api.registerService({
    id: "onepassword-autofill-browser",
    apiVersion: 3,
    async start(context) {
      const owner = new AutofillChecks({
        scheduler: context.scheduler,
        sessionWork: context.sessionWork,
        service,
        cards,
        notifier,
        connects,
        warn: (message) => api.logger.warn(message),
      });
      checks = owner;
      await extension.start();
      context.scheduler.schedule({
        id: "approval-expiry",
        delayMs: 60_000,
        everyMs: 60_000,
        run: () => {
          service.pruneApprovalLinks();
          cards.prune();
        },
      });
      await owner.recover();
    },
    async stop() {
      checks = undefined;
      service.clearApprovalLinks();
      cards.clear();
      await extension.close();
    },
  });
  api.session.controls.registerControlUiDescriptor({
    id: "approval",
    surface: "inline",
    label: "1Password approval",
    requiredScopes: ["operator.admin"],
    version: 1,
  });
  api.session.controls.registerControlUiDescriptor({
    id: "connect",
    surface: "inline",
    label: "Connect 1Password",
    requiredScopes: ["operator.admin"],
    version: 1,
  });
  // Both private card methods share one viewer contract and admission policy.
  const cardMethod = { scope: "operator.write", sessionAccess: cardAccess } as const;
  api.registerGatewayMethod(
    "onepassword.autofill.approval",
    async (options) => {
      const authority = controlUiAuthority(options);
      try {
        authority.assertCurrent();
        const input = z
          .object({
            requestId: z.string().min(1).max(256),
            action: z.enum(["get", "opened"]).default("get"),
            sessionKey: z.string(),
            agentId: z.string().optional(),
          })
          .strict()
          .parse(options.params);
        const target = options.sessionAccessAuthority!.target;
        const scope = JSON.stringify([target.sessionKey, target.sessionId]);
        const snapshot = await service.approval(input.requestId, scope, authority);
        authority.assertCurrent();
        if (
          input.action !== "opened" ||
          snapshot.state !== "pending" ||
          !snapshot.appLink ||
          snapshot.openedAt !== undefined
        ) {
          return snapshot;
        }
        const owner = checks;
        if (!owner) {
          throw new AutofillError("operationFailed");
        }
        // The click only hands the request to the durable checker. Its runs reauthorize
        // the agent turn that requested the logins, never this completed browser RPC.
        if (await service.noteApprovalOpened(input.requestId, scope, authority)) {
          authority.assertCurrent();
          owner.scheduleApproval(input.requestId);
        }
        const opened = await service.approval(input.requestId, scope, authority);
        authority.assertCurrent();
        return opened;
      } catch (error) {
        return {
          state: "error",
          code: error instanceof AutofillError ? error.code : "operationFailed",
        };
      }
    },
    cardMethod,
  );
  api.registerGatewayMethod(
    "onepassword.autofill.connectView",
    async (options) => {
      const authority = controlUiAuthority(options);
      try {
        authority.assertCurrent();
        const input = z
          .object({
            sessionId: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
            action: z.enum(["get", "opened"]).default("get"),
            sessionKey: z.string(),
            agentId: z.string().optional(),
          })
          .strict()
          .parse(options.params);
        const target = options.sessionAccessAuthority!.target;
        const scope = JSON.stringify([target.sessionKey, target.sessionId]);
        const view = (current: AutofillAuthority) =>
          cards.snapshot(input.sessionId, scope, service.consentSession(input.sessionId, current));
        const snapshot = view(authority);
        if (
          input.action !== "opened" ||
          snapshot.state !== "pending" ||
          !cards.opened(input.sessionId, scope)
        ) {
          return snapshot;
        }
        const owner = checks;
        if (!owner) {
          throw new AutofillError("operationFailed");
        }
        await owner.openConnect(input.sessionId, scope);
        authority.assertCurrent();
        return view(authority);
      } catch (error) {
        return {
          state: "error",
          code: error instanceof AutofillError ? error.code : "operationFailed",
        };
      }
    },
    cardMethod,
  );
  api.registerTool(
    {
      contextVersion: 2,
      create: (context) =>
        createAutofillTool(service, context, api.inlineView, cards, () => checks),
    },
    {
      // agenticAutofill.enabled is the opt-in: the tool is registered only when
      // it is true, so a second tool-policy allow would only hide the feature.
      name: "onepassword_autofill",
      workspaceAccess: false,
    },
  );
  for (const action of ["connect", "pickup", "disconnect", "status"] as const) {
    api.registerGatewayMethod(
      `onepassword.autofill.${action}`,
      async (options) => {
        const authority = {
          signal: options.signal,
          assertCurrent() {
            options.signal?.throwIfAborted();
            if (options.client?.invalidated || options.hasCurrentClientAuthority?.() === false) {
              throw new AutofillError("requesterChanged");
            }
            options.sessionMutationCommitGuard?.();
            options.sessionMutationAuthorization?.assertCurrent();
          },
        };
        // Errors contain fixed codes only. The Gateway must never serialize relay/extension objects.
        try {
          authority.assertCurrent();
          switch (action) {
            case "connect":
              return await service.connect(authority);
            case "pickup": {
              if (
                typeof options.params.sessionId !== "string" ||
                !/^[A-Za-z0-9_-]{22}$/.test(options.params.sessionId)
              ) {
                throw new AutofillError("invalidRequest");
              }
              return await service.pickup(options.params.sessionId, authority);
            }
            case "disconnect":
              return await service.disconnect(authority);
            case "status":
              return await service.status(authority);
            default:
              throw new AutofillError("invalidRequest");
          }
        } catch (error) {
          return {
            state: "error",
            code: error instanceof AutofillError ? error.code : "operationFailed",
            guidance: autofillBrowserGuidance,
          };
        }
      },
      { scope: "operator.admin" },
    );
  }
}
