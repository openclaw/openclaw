import "../../styles/approval.css";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  action,
  createMemo,
  createOptimistic,
  createSignal,
  isPending,
  latest,
  Loading,
  onSettled,
  For,
} from "solid-js";
import {
  validateApprovalGetResult,
  validateApprovalResolveResult,
  type ApprovalDecision,
  type ApprovalGetResult,
  type ApprovalResolveResult,
  type ApprovalSnapshot,
} from "../../../../packages/gateway-protocol/src/approval-result-validators.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationContext, ApplicationGatewaySnapshot } from "../../app/context.ts";
import {
  loadSystemAgentApprovalEvidence,
  missingLoginTarget,
  requiresLoginReview,
  reviewedLoginOperation,
} from "../../app/exec-approval.ts";
import { readGatewayOperatorAccess } from "../../app/operator-access.ts";
import { controlUiPublicAssetPath } from "../../app/public-assets.ts";
import {
  GatewayMascot,
  GatewayWordmarkText,
} from "../../components/solid/gateway-connection-view.tsx";
import { useApplication } from "../../lib/reactive/context.ts";
import { createDocumentTitle } from "../../lib/reactive/document-title.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { projectSource } from "../../lib/reactive/projection.ts";
import { defineSolidBridge, type SolidBridgeElement } from "../../lib/solid-bridge.ts";
import {
  ApprovalContent,
  approvalSeverity,
  approvalTitle,
  type ResolutionOrigin,
} from "./approval-presentation.tsx";
const APPROVAL_POLL_INTERVAL_MS = 2_000;
const APPROVAL_MIN_POLL_DELAY_MS = 250;
const APPROVAL_REQUIRED_SCOPE = "operator.approvals";

type ApprovalRequestError = "access" | "connection" | "unavailable" | null;

function isUnavailableApprovalError(error: unknown): boolean {
  if (!(error instanceof GatewayRequestError)) {
    return false;
  }
  const reason = isRecord(error.details) ? error.details.reason : undefined;
  return (
    reason === "APPROVAL_NOT_FOUND" ||
    error.gatewayCode === "APPROVAL_NOT_FOUND" ||
    error.gatewayCode === "INVALID_REQUEST"
  );
}

function appliedDecisionMatches(
  result: ApprovalResolveResult,
  decision: ApprovalDecision,
): boolean {
  if (!result.applied) {
    return true;
  }
  return decision === "deny"
    ? result.approval.status === "denied"
    : result.approval.status === "allowed" && result.approval.decision === decision;
}

type ApprovalPageProps = { approvalId: string };

const approvalIdHandlers = new WeakMap<HTMLElement, () => void>();

function createApprovalPage(
  context: ApplicationContext,
  host: SolidBridgeElement<ApprovalPageProps>,
) {
  const approvalId = () => host.approvalId;
  const state: {
    approval: ApprovalSnapshot | null;
    loginCwd?: string | null;
    pluginReviewEvidence: string | null;
    systemAgentEvidence: string | null;
    systemAgentEvidenceUnavailable: boolean;
    connected: boolean;
    approvalsAccess: boolean;
    approvalGrantAccess: boolean;
    canDecide: boolean | undefined;
    resolvingDecision: ApprovalDecision | null;
    requestError: ApprovalRequestError;
    resolutionOrigin: ResolutionOrigin;
  } = {
    approval: null,
    pluginReviewEvidence: null,
    systemAgentEvidence: null,
    systemAgentEvidenceUnavailable: false,
    connected: false,
    approvalsAccess: true,
    approvalGrantAccess: false,
    canDecide: undefined,
    resolvingDecision: null,
    requestError: null,
    resolutionOrigin: "observed",
  };
  let completion = Promise.withResolvers<void>();
  const [request, setRequest] = createSignal({ completion: completion.promise });
  function beginRead() {
    completion.resolve();
    completion = Promise.withResolvers<void>();
    setRequest({ completion: completion.promise });
  }
  const [optimisticDecision, setOptimisticDecision] = createOptimistic<ApprovalDecision | null>(
    null,
  );
  let presentationLifetime = Promise.withResolvers<void>();
  function retirePresentation() {
    presentationLifetime.resolve();
    presentationLifetime = Promise.withResolvers<void>();
  }
  const presentDecision = action(function* (
    decision: ApprovalDecision,
    pending: Promise<void>,
    retired: Promise<void>,
    isCurrent: () => boolean,
  ) {
    if (isCurrent() && state.resolvingDecision !== null) {
      setOptimisticDecision(decision);
    }
    yield Promise.race([pending, retired]);
  });
  let clientOwner: GatewayBrowserClient | null = null;
  let operationGeneration = 0;
  let activeLookup:
    | { client: GatewayBrowserClient; id: string; generation: number; followUp: boolean }
    | undefined;
  let pollTimer: ReturnType<typeof globalThis.setTimeout> | undefined;
  let boundApprovalId: string | undefined;
  let heading: HTMLHeadingElement | undefined;
  let notify = () => {};
  const view = projectSource(state, {
    read: (source) => source,
    subscribe: (_source, publish) => {
      notify = publish;
      return () => {
        notify = () => {};
      };
    },
    equality: "revision",
  });
  const hasGatewayConnection = (current = state) => current.connected && Boolean(clientOwner);
  const hasApprovalGrantAccess = (current = state) =>
    current.approvalGrantAccess &&
    readGatewayOperatorAccess(context.gateway.snapshot).canGrantApprovals;
  const canDecide = (current = state) => current.canDecide ?? hasApprovalGrantAccess(current);

  function bindApprovalId(force = false) {
    const id = approvalId();
    try {
      if (!force && boundApprovalId === id) {
        return;
      }
      boundApprovalId = id;
      operationGeneration += 1;
      retirePresentation();
      clearPollTimer();
      state.loginCwd = undefined;
      state.approval = null;
      state.canDecide = undefined;
      state.pluginReviewEvidence = null;
      state.systemAgentEvidence = null;
      state.systemAgentEvidenceUnavailable = false;
      beginRead();
      if (!id) {
        completion.resolve();
      }
      state.resolvingDecision = null;
      state.requestError = id ? null : "unavailable";
      state.resolutionOrigin = "observed";
      if (id && state.connected && clientOwner) {
        const generation = operationGeneration;
        queueMicrotask(() => {
          if (operationGeneration === generation) {
            void loadApproval({ id });
          }
        });
      }
    } finally {
      notify();
    }
  }

  function applyGatewaySnapshot(snapshot: ApplicationGatewaySnapshot) {
    try {
      const clientChanged = snapshot.client !== clientOwner;
      const connectionChanged = (snapshot.phase === "connected") !== state.connected;
      const access = readGatewayOperatorAccess(snapshot);
      const approvalAccessChanged = access.canReviewApprovals !== state.approvalsAccess;
      const approvalGrantAccessChanged = access.canGrantApprovals !== state.approvalGrantAccess;
      clientOwner = snapshot.client;
      state.connected = snapshot.phase === "connected";
      state.approvalsAccess = access.canReviewApprovals;
      state.approvalGrantAccess = access.canGrantApprovals;
      if (
        clientChanged ||
        connectionChanged ||
        approvalAccessChanged ||
        approvalGrantAccessChanged
      ) {
        operationGeneration += 1;
        retirePresentation();
        completion.resolve();
        clearPollTimer();
        state.resolvingDecision = null;
        state.pluginReviewEvidence = null;
        state.systemAgentEvidence = null;
        state.systemAgentEvidenceUnavailable = false;
      }
      if (
        clientChanged ||
        (approvalAccessChanged && !state.approvalsAccess) ||
        (state.loginCwd !== undefined && (connectionChanged || approvalGrantAccessChanged))
      ) {
        state.loginCwd = undefined;
        state.approval = null;
        state.canDecide = undefined;
      }
      if (snapshot.phase !== "connected" || !snapshot.client) {
        if (approvalId()) {
          completion.resolve();
          state.requestError =
            !state.approval || state.approval.status === "pending" ? "connection" : null;
        }
        return;
      }
      if (!approvalId()) {
        completion.resolve();
        state.requestError = "unavailable";
        return;
      }
      if (clientChanged || connectionChanged || approvalAccessChanged || !state.approval) {
        void loadApproval();
        return;
      }
      schedulePoll();
    } finally {
      notify();
    }
  }

  function isCurrentOperation(client: GatewayBrowserClient, generation: number, id: string) {
    return (
      hasGatewayConnection() &&
      clientOwner === client &&
      approvalId() === id &&
      operationGeneration === generation
    );
  }

  async function loadApproval(options: { background?: boolean; id?: string } = {}) {
    const client = clientOwner;
    const id = options.id ?? approvalId();
    if (!client || !state.connected || !id) {
      return;
    }
    if (
      activeLookup?.generation === operationGeneration &&
      activeLookup.client === client &&
      activeLookup.id === id
    ) {
      activeLookup.followUp = true;
      if (!options.background) {
        beginRead();
        notify();
      }
      return;
    }
    const generation = ++operationGeneration;
    const lookup = (activeLookup = { client, id, generation, followUp: false });
    const previousStatus = state.approval?.status;
    let shouldFocusTerminal = false;
    clearPollTimer();
    if (!options.background) {
      beginRead();
    }
    notify();
    try {
      const result = await client.request<ApprovalGetResult>("approval.get", {
        id,
        includeParticipation: true,
        includeReviewEvidence: state.approval?.id !== id || state.pluginReviewEvidence === null,
      });
      if (!isCurrentOperation(client, generation, id)) {
        return;
      }
      if (!validateApprovalGetResult(result) || result.approval.id !== id) {
        state.loginCwd = undefined;
        state.approval = null;
        state.pluginReviewEvidence = null;
        state.systemAgentEvidence = null;
        state.systemAgentEvidenceUnavailable = false;
        state.requestError = "unavailable";
        return;
      }
      const { presentation } = result.approval;
      let loginCwd: string | null | undefined;
      if (
        result.approval.status === "pending" &&
        presentation.kind === "exec" &&
        requiresLoginReview(presentation.kind, presentation.warningText)
      ) {
        let cwd = result.reviewEvidence;
        if (cwd === undefined) {
          const detail = await client
            .request<unknown>("exec.approval.get", { id })
            .catch(() => null);
          if (!isCurrentOperation(client, generation, id)) {
            return;
          }
          cwd =
            isRecord(detail) &&
            detail.id === id &&
            detail.expiresAtMs === result.approval.expiresAtMs &&
            detail.commandText === presentation.commandText &&
            detail.warningText === presentation.warningText &&
            detail.host === presentation.host &&
            (detail.nodeId ?? null) === (presentation.nodeId ?? null) &&
            (detail.agentId ?? null) === (presentation.agentId ?? null) &&
            typeof detail.loginOperation === "string" &&
            /^[a-f0-9]{64}$/.test(detail.loginOperation) &&
            typeof detail.cwd === "string"
              ? detail.cwd
              : undefined;
        }
        loginCwd = missingLoginTarget("exec", { ...presentation, cwd }) ? null : cwd;
        if (!loginCwd) {
          result.approval = {
            ...result.approval,
            presentation: {
              ...presentation,
              allowedDecisions: presentation.allowedDecisions.filter((item) => item === "deny"),
            },
          };
        }
      }
      state.loginCwd = loginCwd;
      const previousApproval = state.approval;
      state.pluginReviewEvidence =
        result.approval.status === "pending" && result.approval.presentation.kind === "plugin"
          ? (result.reviewEvidence ??
            (previousApproval?.id === result.approval.id ? state.pluginReviewEvidence : null))
          : null;
      const sameSystemAgentProposal =
        previousApproval?.status === "pending" &&
        result.approval.status === "pending" &&
        previousApproval.id === result.approval.id &&
        previousApproval.presentation.kind === "system-agent" &&
        result.approval.presentation.kind === "system-agent" &&
        previousApproval.presentation.proposalHash === result.approval.presentation.proposalHash;
      state.requestError = null;
      state.canDecide = result.canDecide;
      state.approval = result.approval;
      if (!sameSystemAgentProposal) {
        state.systemAgentEvidence = null;
        state.systemAgentEvidenceUnavailable = false;
      }
      if (result.approval.status === "pending") {
        state.resolutionOrigin = "observed";
      } else if (previousStatus === "pending" && state.resolutionOrigin === "observed") {
        state.resolutionOrigin = "elsewhere";
        shouldFocusTerminal = true;
      }
      if (
        result.approval.status === "pending" &&
        result.approval.presentation.kind === "system-agent"
      ) {
        notify();
        let evidence: string | null = null;
        try {
          evidence = await loadSystemAgentApprovalEvidence(
            client,
            id,
            result.approval.presentation.proposalHash,
          );
        } catch {}
        if (!isCurrentOperation(client, generation, id)) {
          return;
        }
        state.systemAgentEvidence = evidence;
        state.systemAgentEvidenceUnavailable = evidence === null;
      }
    } catch (error) {
      if (!isCurrentOperation(client, generation, id)) {
        return;
      }
      const refused = error instanceof GatewayRequestError && error.gatewayCode === "FORBIDDEN";
      if (refused || isUnavailableApprovalError(error)) {
        state.requestError = refused && !state.approval ? "access" : "unavailable";
        state.loginCwd = undefined;
        state.approval = null;
        state.pluginReviewEvidence = null;
        state.systemAgentEvidence = null;
        state.systemAgentEvidenceUnavailable = false;
      } else {
        state.requestError = "connection";
      }
    } finally {
      if (activeLookup === lookup) {
        activeLookup = undefined;
      }
      if (isCurrentOperation(client, generation, id)) {
        completion.resolve();
        schedulePoll();
        notify();
      }
    }
    if (lookup.followUp && pollTimer !== undefined) {
      void loadApproval({ background: true });
    }
    if (shouldFocusTerminal && isCurrentOperation(client, generation, id)) {
      await focusTerminalState();
    }
  }

  async function resolveApproval(decision: ApprovalDecision) {
    const approval = state.approval;
    const client = clientOwner;
    const id = approvalId();
    if (
      !client ||
      !state.connected ||
      !canDecide() ||
      !id ||
      approval?.status !== "pending" ||
      approval.id !== id ||
      (decision !== "deny" &&
        approval.presentation.kind === "system-agent" &&
        state.systemAgentEvidence === null) ||
      !Array.prototype.includes.call(approval.presentation.allowedDecisions, decision) ||
      state.resolvingDecision !== null
    ) {
      return;
    }
    const kind = approval.presentation.kind;
    const review = reviewedLoginOperation(
      kind,
      decision,
      approval.presentation.kind === "exec" ? approval.presentation.warningText : undefined,
    );
    if (review.reviewedOperation && (!state.loginCwd || approval.expiresAtMs <= Date.now())) {
      return;
    }
    const generation = ++operationGeneration;
    completion.resolve();
    const isCurrentDecision = () => isCurrentOperation(client, generation, id) && canDecide();
    const retired = presentationLifetime.promise;
    let shouldFocusTerminal = false;
    let shouldRecoverCanonicalState = false;
    clearPollTimer();
    state.resolvingDecision = decision;
    state.requestError = null;
    notify();
    const pending = applyDecision(client);
    await Promise.resolve();
    try {
      await presentDecision(decision, pending, retired, isCurrentDecision);
    } catch (error) {
      if (isCurrentDecision()) {
        state.requestError = isUnavailableApprovalError(error) ? "unavailable" : "connection";
        notify();
      }
    }

    if (shouldRecoverCanonicalState && isCurrentDecision()) {
      await loadApproval({ background: true });
      return;
    }
    if (shouldFocusTerminal && isCurrentDecision()) {
      await focusTerminalState();
    }

    async function applyDecision(admittedClient: GatewayBrowserClient) {
      try {
        const result = await admittedClient.request<ApprovalResolveResult>("approval.resolve", {
          id,
          kind,
          decision,
          ...review,
        });
        if (!isCurrentDecision()) {
          return;
        }
        if (
          !validateApprovalResolveResult(result) ||
          result.approval.id !== id ||
          result.approval.presentation.kind !== kind ||
          !appliedDecisionMatches(result, decision)
        ) {
          state.requestError = "connection";
          shouldRecoverCanonicalState = true;
        } else {
          state.loginCwd = undefined;
          state.approval = result.approval;
          state.pluginReviewEvidence = null;
          state.systemAgentEvidence = null;
          state.systemAgentEvidenceUnavailable = false;
          state.resolutionOrigin = result.applied ? "here" : "elsewhere";
          shouldFocusTerminal = true;
        }
      } catch (error) {
        if (!isCurrentDecision()) {
          return;
        }
        state.requestError = isUnavailableApprovalError(error) ? "unavailable" : "connection";
      } finally {
        if (isCurrentDecision()) {
          state.resolvingDecision = null;
          schedulePoll();
          notify();
        }
      }
    }
  }

  async function focusTerminalState() {
    await Promise.resolve();
    if (state.approval?.status === "pending") {
      return;
    }
    heading?.focus({ preventScroll: true });
    if (typeof heading?.scrollIntoView === "function") {
      heading.scrollIntoView({ behavior: "auto", block: "center", inline: "nearest" });
    }
  }

  function clearPollTimer() {
    globalThis.clearTimeout(pollTimer);
    pollTimer = undefined;
  }

  function schedulePoll() {
    clearPollTimer();
    const approval = state.approval;
    if (
      !hasGatewayConnection() ||
      state.resolvingDecision !== null ||
      state.requestError === "unavailable" ||
      approval?.status !== "pending" ||
      document.visibilityState !== "visible"
    ) {
      return;
    }
    const untilDeadline = approval.expiresAtMs - Date.now();
    const delay = Math.max(
      APPROVAL_MIN_POLL_DELAY_MS,
      Math.min(APPROVAL_POLL_INTERVAL_MS, untilDeadline + APPROVAL_MIN_POLL_DELAY_MS),
    );
    pollTimer = globalThis.setTimeout(() => {
      pollTimer = undefined;
      void loadApproval({ background: true });
    }, delay);
  }

  const handleVisibilityChange = () => {
    if (document.visibilityState !== "visible") {
      clearPollTimer();
      return;
    }
    if (
      state.approval?.status === "pending" &&
      hasGatewayConnection() &&
      state.resolvingDecision === null
    ) {
      void loadApproval({ background: true });
    }
  };

  onSettled(() => {
    const stopVisibility = listen(document, "visibilitychange", handleVisibilityChange);
    bindApprovalId(true);
    const stopGateway = context.gateway.subscribe(applyGatewaySnapshot);
    applyGatewaySnapshot(context.gateway.snapshot);
    approvalIdHandlers.set(host, () => bindApprovalId());
    return () => {
      approvalIdHandlers.delete(host);
      stopVisibility();
      stopGateway();
      operationGeneration += 1;
      retirePresentation();
      completion.resolve();
      clearPollTimer();
      clientOwner = null;
    };
  });
  createDocumentTitle(() => {
    const current = view.read();
    const pageTitle =
      current.requestError === "access"
        ? t("approvalPage.accessRequiredTitle")
        : current.requestError === "unavailable"
          ? t("approvalPage.unavailableTitle")
          : current.requestError === "connection" && !current.approval
            ? t("approvalPage.connectionErrorTitle")
            : current.approval
              ? approvalTitle(current.approval, current.resolutionOrigin)
              : t("approvalPage.loadingTitle");
    return `${pageTitle} — ${t("approvalPage.brandName")}`;
  });
  return {
    read: view.read,
    resolvingDecision: () => optimisticDecision() ?? view.read().resolvingDecision,
    request,
    hasGatewayConnection: () => hasGatewayConnection(view.read()),
    canDecide: () => canDecide(view.read()),
    loadApproval,
    resolveApproval,
    setHeading: (element: HTMLHeadingElement) => {
      heading = element;
    },
  };
}

export const ApprovalPage = defineSolidBridge<ApprovalPageProps>(
  "openclaw-approval-page",
  (_props, host) => {
    const context = useApplication();
    const page = createApprovalPage(context, host);
    const initialRead = createMemo(() => (page.read().approval ? null : page.request()));
    function ReadyFrame() {
      const ready = createMemo(() => page.request().completion);
      const read = () => {
        if (!page.read().approval) {
          ready();
          return page.read();
        }
        latest(ready);
        return page.read();
      };
      const loading = () => {
        read();
        return isPending(ready);
      };
      return <Frame read={read} loading={loading()} />;
    }
    function Frame(props: { loading: boolean; read?: typeof page.read }) {
      const read = () => (props.read ?? page.read)();
      const approvals = () => {
        const approval = read().approval;
        return approval ? [approval] : [];
      };
      const missingScope = () => read().requestError === "access" && !props.loading;
      const disconnected = () => read().requestError === "connection" && !read().approval;
      const unavailable = () =>
        !missingScope() &&
        !props.loading &&
        !disconnected() &&
        (read().requestError === "unavailable" || !read().approval);
      const documentState = () =>
        missingScope()
          ? "missing-scope"
          : read().requestError === "unavailable"
            ? "unavailable"
            : disconnected()
              ? "connection-error"
              : (read().approval?.status ?? "loading");
      const severity = () => approvalSeverity(read().approval?.presentation);
      const retry = (className: string) => (
        <button
          type="button"
          class={className}
          disabled={!page.hasGatewayConnection() || props.loading}
          onClick={() => void page.loadApproval()}
        >
          {t("approvalPage.retry")}
        </button>
      );
      const renderState = (kind: "loading" | "unavailable" | "missing-scope" | "connection") => {
        const title = {
          loading: "approvalPage.loadingTitle",
          unavailable: "approvalPage.unavailableTitle",
          "missing-scope": "approvalPage.accessRequiredTitle",
          connection: "approvalPage.connectionErrorTitle",
        }[kind];
        const description = {
          loading: "approvalPage.loadingDescription",
          unavailable: "approvalPage.unavailableDescription",
          connection: "approvalPage.connectionErrorDescription",
        };
        return (
          <div
            class={[
              kind === "unavailable" ? "gateway-connection-view__body" : "approval-page__state",
              `approval-page__state--${kind === "missing-scope" ? "unavailable" : kind}`,
            ]}
            role={kind === "loading" ? "status" : "alert"}
          >
            {kind === "unavailable" ? (
              <GatewayMascot pose="error" />
            ) : kind === "loading" ? (
              <div class="spinner-art approval-page__spinner" aria-hidden="true" />
            ) : (
              <div class="approval-page__state-mark" aria-hidden="true">
                !
              </div>
            )}
            <h1 ref={page.setHeading} id="approval-page-title">
              {t(title)}
            </h1>
            <p class={kind === "unavailable" ? "gateway-connection-view__description" : undefined}>
              {kind === "missing-scope" ? (
                <>
                  {t("approvalPage.accessRequiredDescription")}{" "}
                  <code>{APPROVAL_REQUIRED_SCOPE}</code>
                </>
              ) : (
                t(description[kind])
              )}
            </p>
            {kind === "unavailable" ? (
              <div class="gateway-connection-view__actions">
                <a class="btn primary" href={`${context.basePath}/chat`}>
                  {t("approvalPage.openControlUi")}
                </a>
              </div>
            ) : null}
            {kind === "connection" ? retry("btn") : null}
          </div>
        );
      };
      return (
        <main
          class={["approval-page", { "approval-page--unavailable": unavailable() }]}
          data-state={documentState()}
        >
          {unavailable() ? null : <div class="approval-page__backdrop" aria-hidden="true" />}
          <section
            class={[
              unavailable() ? "gateway-connection-view" : "approval-page__card",
              { [`approval-page__card--severity-${severity()}`]: !unavailable() },
            ]}
            aria-labelledby="approval-page-title"
            aria-busy={props.loading || page.resolvingDecision() !== null ? "true" : "false"}
          >
            {unavailable() ? (
              <header class="topbar-connection-brand approval-page__status-brand">
                <GatewayWordmarkText
                  class="approval-page__status-wordmark"
                  fill="currentColor"
                  label={t("approvalPage.brandName")}
                />
              </header>
            ) : (
              <header class="approval-page__brand">
                <img
                  class="approval-page__logo"
                  src={controlUiPublicAssetPath("apple-touch-icon.png", context.resourceBasePath)}
                  alt=""
                />
                <div>
                  <div class="approval-page__eyebrow">{t("approvalPage.eyebrow")}</div>
                  <div class="approval-page__brand-name">{t("approvalPage.brandName")}</div>
                </div>
              </header>
            )}
            <div class={unavailable() ? undefined : "approval-page__content"}>
              {missingScope() ? (
                renderState("missing-scope")
              ) : props.loading && !read().approval ? (
                renderState("loading")
              ) : disconnected() ? (
                renderState("connection")
              ) : read().requestError === "unavailable" || !read().approval ? (
                renderState("unavailable")
              ) : (
                <For each={approvals()} keyed={(approval) => approval.id}>
                  {(approval) => (
                    <ApprovalContent approval={approval()} page={page} retry={retry} />
                  )}
                </For>
              )}
            </div>
          </section>
          {unavailable() ? null : (
            <a class="approval-page__back-link" href={`${context.basePath}/chat`}>
              {t("approvalPage.openControlUi")}
            </a>
          )}
        </main>
      );
    }
    return (
      <Loading on={initialRead()} fallback={<Frame loading={true} />}>
        <ReadyFrame />
      </Loading>
    );
  },
  {
    properties: { approvalId: { default: "", attribute: "approval-id" } },
    propertyChanged: (host) => approvalIdHandlers.get(host)?.(),
  },
);
