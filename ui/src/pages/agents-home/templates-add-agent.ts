import {
  GatewayProtocolRequestError,
  isGatewayProtocolResponseError,
} from "@openclaw/gateway-client/browser";
import type { TemplatesAddApplyResult } from "@openclaw/gateway-protocol";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { RouteLocation } from "@openclaw/uirouter";
import { readClawHubRiskAcknowledgementRequiredError } from "../../../../packages/gateway-protocol/src/clawhub-trust-error-details.js";
import {
  selectNextTemplateAgentId,
  templateAgentCopyNumber,
} from "../../../../src/templates/add-agent-id.js";
import { pathForTemplateCatalogEntry, routeIdFromPath } from "../../app-route-paths.ts";
import { selectApplicationSession } from "../../app/agent-selection.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import { completeAgentCreation } from "../../lib/agents/creation-recovery.runtime.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { sessionNavigationTarget } from "../../lib/sessions/route-navigation.ts";
import {
  buildAgentMainSessionKey,
  resolveUiConfiguredMainKey,
} from "../../lib/sessions/session-key.ts";
import { showToast } from "../../lib/toast.ts";
import { retainCreatedComposer } from "../new-session/creation-composer-registry.ts";
import { CreationComposer } from "../new-session/creation-composer.ts";
import { templateArtworkAvatar } from "./template-artwork.tsx";
import { observeAdmittedTemplateAdd } from "./templates-add-observe.ts";
import {
  applyTemplateAdd,
  type TemplateCatalogEntry,
  type TemplateCatalogSource,
} from "./templates-catalog-client.ts";

export type TemplateAddFailure = {
  entry: TemplateCatalogEntry;
  message: string;
  catalogShelf?: string;
  trustWarning?: string;
};

type FailureReceiver = (failure: TemplateAddFailure) => boolean;
type FailureMailbox = {
  waiting?: { location: RouteLocation; scopeKey: number; failure: TemplateAddFailure };
  receivers: Set<FailureReceiver>;
};
const failureMailboxes = new WeakMap<ApplicationContext, FailureMailbox>();

function failureMailbox(context: ApplicationContext): FailureMailbox {
  let mailbox = failureMailboxes.get(context);
  if (!mailbox) {
    mailbox = { receivers: new Set() };
    failureMailboxes.set(context, mailbox);
  }
  return mailbox;
}

function isReturnVisit(
  context: ApplicationContext,
  waiting: NonNullable<FailureMailbox["waiting"]>,
) {
  return (
    waiting.location === context.router.getState().location &&
    waiting.scopeKey === gatewayPresentationScope(context.gateway).key
  );
}

export function dismissTemplateAddConsent(
  context: ApplicationContext,
  failure: TemplateAddFailure,
) {
  const mailbox = failureMailboxes.get(context);
  if (mailbox?.waiting?.failure === failure && isReturnVisit(context, mailbox.waiting)) {
    mailbox.waiting = undefined;
  }
}

export function receiveTemplateAddFailures(
  context: ApplicationContext,
  receive: FailureReceiver,
): () => void {
  const mailbox = failureMailbox(context);
  mailbox.receivers.add(receive);
  const waiting = mailbox.waiting;
  if (waiting && (!isReturnVisit(context, waiting) || receive(waiting.failure))) {
    mailbox.waiting = undefined;
  }
  return () => mailbox.receivers.delete(receive);
}

export async function addTemplateAgent(
  context: ApplicationContext,
  template: {
    entry: TemplateCatalogEntry;
    source: TemplateCatalogSource;
    catalogShelf?: string;
    agentId: string;
    agentName?: string;
    resolveAgent?: () => Promise<{ agentId: string }>;
  },
  acknowledgeClawHubRisk: boolean,
) {
  const { source } = template;
  let client = context.gateway.snapshot.client;
  const scopeKey = gatewayPresentationScope(context.gateway).key;
  const ownsScope = () => gatewayPresentationScope(context.gateway).key === scopeKey;
  const isCurrent = () => context.gateway.snapshot.client === client && ownsScope();
  if (!client) {
    throw new Error(t("templatesCatalog.addFailed"));
  }
  const agentId = selectNextTemplateAgentId(
    template.agentId,
    context.agents.state.agentsList?.agents.map((agent) => agent.id) ?? [],
  );
  const copy = templateAgentCopyNumber(template.agentId, agentId);
  const baseName = template.agentName ?? template.entry.displayName;
  const name = copy > 1 ? `${baseName} ${copy}` : baseName;
  const avatarUrl = templateArtworkAvatar(template.entry.iconUrl);
  const pending = context.agents.beginCreation({ id: agentId, name });
  if (!pending) {
    return;
  }
  const initialLocation = context.router.getState().location;
  const initialRoute = routeIdFromPath(initialLocation.pathname, context.basePath);
  let selectionRevision = context.agentSelection.intentRevision;
  const creation = {
    sessionKey: buildAgentMainSessionKey({
      agentId,
      mainKey: resolveUiConfiguredMainKey({
        agentsList: context.agents.state.agentsList,
        hello: context.gateway.snapshot.hello,
      }),
    }),
    admitted: false,
  };
  let durable = false;
  let setupComplete = false;
  let requestAgentId = agentId;
  let resolveAgent = template.resolveAgent;
  const target = sessionNavigationTarget({
    context,
    face: "chat",
    sessionKey: creation.sessionKey,
    agentId,
    exactKey: true,
  });
  let displayPathname = target.options.pathname;
  const observation = new AbortController();
  const composer = new CreationComposer(
    context,
    agentId,
    false,
    () => {},
    () => {
      observation.abort();
      clearChat();
    },
  );
  composer.assistantName = name;
  const clearChat = context.chatSubmissions.beginCreate({
    creation,
    composer,
    displayName: name,
    ...(avatarUrl ? { avatarUrl } : {}),
    message: null,
    canDisplay: () =>
      ownsScope() && context.router.getState().location.pathname === displayPathname,
  });
  context.navigate("chat", target.options);
  let location = context.router.getState().location;
  const ownsForeground = () =>
    context.router.getState().location === location &&
    context.agentSelection.intentRevision === selectionRevision;
  const durableAdmission = (saved: { agentId: string; sessionKey: string }) => {
    if (durable || !isCurrent() || !pending.isCurrent()) {
      return;
    }
    durable = true;
    requestAgentId = saved.agentId;
    composer.accept(
      { key: saved.sessionKey, initialRun: { status: "idle" } },
      { initializationPending: true },
    );
    retainCreatedComposer(context, saved.sessionKey, composer);
    completeAgentCreation(context.agents.state, pending, { id: saved.agentId, name });
    const foreground = ownsForeground();
    const canonical = sessionNavigationTarget({
      context,
      face: "chat",
      sessionKey: saved.sessionKey,
      agentId: saved.agentId,
      exactKey: true,
    });
    const retargeted = saved.sessionKey !== creation.sessionKey;
    displayPathname = canonical.options.pathname;
    context.chatSubmissions.retargetCreate(creation, saved.sessionKey);
    if (foreground) {
      selectApplicationSession({
        selection: context.agentSelection,
        gateway: context.gateway,
        sessionKey: saved.sessionKey,
        agentId: saved.agentId,
      });
      selectionRevision = context.agentSelection.intentRevision;
      if (retargeted) {
        context.replace("chat", canonical.options);
        location = context.router.getState().location;
      }
    }
    void context.agents.refreshList();
  };
  const admit = (ready: { agentId: string; sessionKey: string }, complete = false) => {
    if (setupComplete || !isCurrent() || (!durable && !pending.isCurrent())) {
      return;
    }
    durableAdmission(ready);
    composer.error = null;
    composer.recovery = undefined;
    composer.accept(
      { key: ready.sessionKey, initialRun: { status: "idle" } },
      complete ? undefined : { initializationPending: true },
    );
    setupComplete = complete;
    creation.admitted = true;
    if (complete) {
      clearChat();
    } else {
      context.chatSubmissions.notifyCreate();
    }
    composer.notify();
  };
  let applying = false;
  const apply = async () => {
    if (
      applying ||
      !ownsScope() ||
      context.gateway.snapshot.phase !== "connected" ||
      !context.gateway.snapshot.client ||
      setupComplete ||
      (durable &&
        (!composer.canDisplay() ||
          (context.chatSubmissions.creationFor(creation.sessionKey) !== creation &&
            context.chatSubmissions.readSessionSetupComposer(creation.sessionKey) !== composer)))
    ) {
      return;
    }
    client = context.gateway.snapshot.client;
    applying = true;
    const retry = durable;
    if (composer.recovery) {
      composer.recovery.pending = true;
      composer.error = null;
      composer.notify();
    }
    let requestId: string | undefined;
    let requestStarted = false;
    let observedRejection = false;
    const unsubscribe = context.gateway.subscribeEvents((event) => {
      const payload = event.payload;
      if (
        event.event === "templates.add.progress" &&
        isRecord(payload) &&
        requestId !== undefined &&
        payload.requestId === requestId &&
        (payload.stage === "agent-ready" || payload.stage === "agent-admitted") &&
        typeof payload.agentId === "string" &&
        typeof payload.sessionKey === "string"
      ) {
        const saved = { agentId: payload.agentId, sessionKey: payload.sessionKey };
        if (payload.stage === "agent-admitted") {
          durableAdmission(saved);
        } else {
          admit(saved);
        }
      }
    });
    try {
      if (resolveAgent) {
        let connected = context.gateway.snapshot.phase === "connected";
        const stop = context.gateway.subscribe((snapshot) => {
          connected &&= snapshot.phase === "connected" && isCurrent();
        });
        let identity: { agentId: string };
        try {
          identity = await resolveAgent();
        } finally {
          stop();
        }
        if (!isCurrent()) {
          return;
        }
        if (!connected) {
          throw new Error(t("templatesCatalog.addFailed"));
        }
        requestAgentId = selectNextTemplateAgentId(
          identity.agentId,
          context.agents.state.agentsList?.agents.map((agent) => agent.id) ?? [],
        );
        resolveAgent = undefined;
      }
      requestStarted = true;
      let result: TemplatesAddApplyResult | undefined;
      try {
        result = await applyTemplateAdd(client, source, {
          agentId: requestAgentId,
          ...(retry ? { resume: true as const } : {}),
          acknowledgeClawHubRisk,
          onSent: (id) => {
            requestId = id;
          },
        });
      } catch (error) {
        if (!durable || !requestId || (isCurrent() && isGatewayProtocolResponseError(error))) {
          throw error;
        }
      }
      if ((!result || !isCurrent()) && durable && requestId && composer.canRecover()) {
        unsubscribe();
        const observed = await observeAdmittedTemplateAdd(
          context.gateway,
          composer,
          { requestId, agentId: requestAgentId },
          observation.signal,
        );
        if (!observed) {
          return;
        }
        client = observed.client;
        if (observed.outcome.status === "rejected") {
          observedRejection = true;
          throw new GatewayProtocolRequestError(observed.outcome.error);
        }
        result = observed.outcome.result;
      }
      if (!result || !isCurrent()) {
        return;
      }
      if (result.agentId && (result.status === "complete" || result.agentRetained)) {
        if (result.sessionKey) {
          const saved = { agentId: result.agentId, sessionKey: result.sessionKey };
          if (result.initializationPending) {
            durableAdmission(saved);
          } else {
            admit(saved, true);
          }
        }
      }
      if (result.status !== "complete" || !creation.admitted) {
        const message =
          result.error?.code === "agent_runtime_recovery_required"
            ? t("templatesCatalog.setupRecoveryRequired", { name })
            : (result.error?.message ?? t("templatesCatalog.addFailed"));
        throw new Error(message);
      }
    } catch (error) {
      const rejected = observedRejection || isGatewayProtocolResponseError(error);
      if (isCurrent() && !retry && !creation.admitted && (!requestStarted || rejected)) {
        const foreground = ownsForeground();
        const admitted = durable;
        durable = false;
        composer.dispose();
        if (admitted) {
          void context.agents.refreshList();
        }
        const trustWarning =
          !acknowledgeClawHubRisk && rejected
            ? readClawHubRiskAcknowledgementRequiredError(error)?.warning
            : undefined;
        const failure: TemplateAddFailure = {
          entry: template.entry,
          message: formatUiError(error),
          catalogShelf: template.catalogShelf,
          ...(trustWarning ? { trustWarning } : {}),
        };
        if (foreground) {
          context.replace(
            "templates",
            initialRoute === "templates"
              ? initialLocation
              : {
                  pathname: pathForTemplateCatalogEntry(source.packageName, context.basePath),
                  search: `?${new URLSearchParams({ version: source.version })}`,
                  hash: "",
                },
          );
          const mailbox = failureMailbox(context);
          mailbox.waiting = { location: context.router.getState().location, scopeKey, failure };
          for (const receive of mailbox.receivers) {
            receive(failure);
          }
        } else {
          showToast({ severity: "error", message: failure.message });
        }
      } else if (isCurrent() && !observation.signal.aborted) {
        const message = formatUiError(error);
        if (durable && !setupComplete) {
          composer.error = message;
          composer.recovery = {
            error: message,
            label: t("newSession.retrySetup"),
            pending: true,
            retry: () => {
              void apply();
            },
          };
          if (
            composer.canDisplay() &&
            context.chatSubmissions.readCreateComposer(creation.sessionKey) === composer
          ) {
            return;
          }
        }
        if (!creation.admitted && !durable && ownsForeground() && initialRoute) {
          context.replace(initialRoute, initialLocation);
        }
        showToast({
          severity: creation.admitted || durable ? "warning" : "error",
          message,
        });
      }
    } finally {
      unsubscribe();
      pending.clear();
      if (!durable || setupComplete || !isCurrent()) {
        clearChat();
      }
      composer.releaseDraft();
      applying = false;
      if (composer.recovery) {
        composer.recovery.pending = false;
        composer.notify();
      }
    }
  };
  await apply();
}
