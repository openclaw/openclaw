import type {
  SystemAgentChatHistoryResult,
  SystemAgentChatParams,
  SystemAgentChatResult,
  SystemChangesListResult,
} from "@openclaw/gateway-protocol";
import { GATEWAY_SERVER_CAPS } from "@openclaw/gateway-protocol/frame-guards";
import { createMemo, createSignal, Errored, For, Loading, onSettled, Show } from "solid-js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationGatewaySnapshot } from "../../app/context.ts";
import {
  SettingsPage,
  SettingsPageHeader,
  SettingsSection,
  RetryAction,
  SettingsLoadingSkeleton,
} from "../../components/solid/settings-ui.tsx";
import { registerPluginManagementEnglish } from "../../i18n/locales/en-plugin-management.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { canCallGatewayMethod, isGatewayCapabilityAdvertised } from "../../lib/gateway-methods.ts";
import { projectGateway } from "../../lib/reactive/application.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { selectedHomeTarget } from "../../lib/sessions/home-target.ts";
import { sessionNavigationTarget } from "../../lib/sessions/route-navigation.ts";
import { buildAgentMainSessionKey } from "../../lib/sessions/session-key.ts";
import { getSafeLocalStorage } from "../../local-storage.ts";
import { SystemChangeHistory, type HistorySnapshot } from "./change-history.tsx";
import "../../styles/system-history.css";

registerEnglishCatalog(registerPluginManagementEnglish);
type HistoryScope = {
  client: GatewayBrowserClient;
  profile: string | undefined;
  recoveryScope: string | undefined;
  changes: boolean;
  transcript: boolean;
  review: boolean;
};

function canReview(snapshot: ApplicationGatewaySnapshot): boolean {
  return (
    canCallGatewayMethod(snapshot, "openclaw.chat", "operator.admin") &&
    isGatewayCapabilityAdvertised(snapshot, GATEWAY_SERVER_CAPS.SYSTEM_AGENT_REVIEW_PENDING) ===
      true
  );
}
function savedSetupSession(): string | null {
  try {
    const id = getSafeLocalStorage()?.getItem("openclaw.custodian.session.v1");
    return id && id.trim() && id.length <= 512 ? id : null;
  } catch {
    return null;
  }
}

function PendingSetupChange(props: {
  scope: HistoryScope;
  sessionId: string;
  onDecision: () => void;
}) {
  const context = useApplication();
  const [result, setResult] = createSignal<SystemAgentChatResult | null>(null);
  const [error, setError] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  let pending = false;
  let mounted = true;
  onSettled(() => () => {
    mounted = false;
  });
  const current = () => {
    const snapshot = context.gateway.snapshot;
    return (
      mounted &&
      snapshot.client === props.scope.client &&
      snapshot.selfUser?.id === props.scope.profile &&
      snapshot.hello?.auth?.recoveryScope === props.scope.recoveryScope &&
      canReview(snapshot) &&
      savedSetupSession() === props.sessionId
    );
  };
  async function review(reviewPending: NonNullable<SystemAgentChatParams["reviewPending"]>) {
    if (pending || !current()) {
      return;
    }
    pending = true;
    setBusy(true);
    setError("");
    setResult(null);
    try {
      const reply = await props.scope.client.request<SystemAgentChatResult>("openclaw.chat", {
        sessionId: props.sessionId,
        reviewPending,
      });
      if (current()) {
        setResult(reply);
        if (reviewPending !== "inspect") {
          props.onDecision();
          if (reply.handoff?.kind === "model-accounts") {
            context.navigate("profile");
          } else if (reply.action === "open-agent") {
            const roster = reply.agentId ? await context.agents.refreshList() : undefined;
            if (current()) {
              const target = reply.agentId
                ? {
                    agentId: reply.agentId,
                    sessionKey: buildAgentMainSessionKey({
                      agentId: reply.agentId,
                      mainKey: roster?.mainKey,
                    }),
                  }
                : selectedHomeTarget(context);
              context.navigate(
                "chat",
                sessionNavigationTarget({
                  context,
                  ...target,
                  row: null,
                  draft: reply.agentDraft === "hatch" ? t("custodian.hatchDraft") : undefined,
                  face: "chat",
                }).options,
              );
            }
          }
        }
      }
    } catch (cause) {
      if (current()) {
        setError(formatUiError(cause));
      }
    } finally {
      pending = false;
      setBusy(false);
    }
  }
  return (
    <SettingsSection title={t("systemHistory.pendingTitle")}>
      <Show when={error()}>{(message) => <p role="alert">{message()}</p>}</Show>
      <Show when={result()}>
        {(reply) => (
          <p role="status" class="system-history__transcript">
            {reply().reply}
          </p>
        )}
      </Show>
      <Show
        when={result()?.proposalId}
        fallback={
          <button type="button" disabled={busy()} onClick={() => void review("inspect")}>
            {t("systemHistory.reviewPending")}
          </button>
        }
      >
        {(id) => (
          <>
            <button
              type="button"
              onClick={() => void review({ proposalId: id(), decision: "allow-once" })}
            >
              {t("systemHistory.allowOnce")}
            </button>
            <button
              type="button"
              onClick={() => void review({ proposalId: id(), decision: "deny" })}
            >
              {t("systemHistory.deny")}
            </button>
          </>
        )}
      </Show>
    </SettingsSection>
  );
}

function HistoryContents(props: { scope: HistoryScope }) {
  const owner: {
    busy: boolean;
    refreshQueued: boolean;
    retired: boolean;
    snapshot: HistorySnapshot;
  } = {
    busy: false,
    refreshQueued: false,
    retired: false,
    snapshot: { entries: [], nextCursor: null, error: null, loaded: false },
  };
  const [receipt, setReceipt] = createSignal<{
    reset: boolean;
    result: Promise<HistorySnapshot>;
  } | null>(null);
  function loadChanges(reset: boolean) {
    const scope = props.scope;
    const cursor = reset ? undefined : owner.snapshot.nextCursor;
    if (!scope.changes || owner.retired || (!reset && !cursor)) {
      return;
    }
    if (owner.busy) {
      // A decision may commit during pagination. Its refresh must read the new first page.
      owner.refreshQueued ||= reset;
      return;
    }
    owner.busy = true;
    const completion = scope.client
      .request<SystemChangesListResult>("openclaw.changes.list", {
        limit: 50,
        ...(cursor ? { beforeCursor: cursor } : {}),
      })
      .then((result) => {
        if (!owner.retired) {
          owner.snapshot = {
            entries: reset ? result.entries : [...owner.snapshot.entries, ...result.entries],
            nextCursor: result.nextCursor ?? null,
            error: null,
            loaded: true,
          };
        }
        return owner.snapshot;
      })
      .catch((error: unknown) => {
        if (!owner.retired) {
          owner.snapshot = { ...owner.snapshot, error: formatUiError(error), loaded: true };
        }
        return owner.snapshot;
      })
      .finally(() => {
        owner.busy = false;
        if (owner.refreshQueued) {
          owner.refreshQueued = false;
          loadChanges(true);
        }
      });
    setReceipt({ reset, result: completion });
  }
  const [revision, refreshTranscript] = createSignal(0);
  const [savedSession, setSavedSession] = createSignal(savedSetupSession());
  const syncSession = () => setSavedSession(savedSetupSession());
  const transcript = createMemo(() => {
    revision();
    return props.scope.transcript
      ? props.scope.client.request<SystemAgentChatHistoryResult>("openclaw.chat.history", {
          limit: 200,
        })
      : Promise.resolve({ turns: [] });
  });
  onSettled(() => {
    loadChanges(true);
    const stopStorage = listen(window, "storage", syncSession);
    return () => {
      stopStorage();
      owner.retired = true;
    };
  });
  return (
    <>
      <Show when={props.scope.review && savedSession()} keyed>
        {(id) => (
          <PendingSetupChange
            scope={props.scope}
            sessionId={id}
            onDecision={() => {
              refreshTranscript((n) => n + 1);
              loadChanges(true);
            }}
          />
        )}
      </Show>
      <Show when={props.scope.changes}>
        <SystemChangeHistory request={receipt()} previous={owner.snapshot} onLoad={loadChanges} />
      </Show>
      <Show when={props.scope.transcript}>
        <SettingsSection title={t("systemHistory.setupTitle")}>
          <p>{t("systemHistory.setupDescription")}</p>
          <Errored
            fallback={(error, reset) => (
              <div role="alert">
                {formatUiError(error())}
                <RetryAction onRetry={reset} />
              </div>
            )}
          >
            <Loading fallback={<SettingsLoadingSkeleton label={t("common.loading")} />}>
              <Show
                when={transcript().turns.length}
                fallback={<p role="status">{t("systemHistory.empty")}</p>}
              >
                <For each={transcript().turns}>
                  {(turn) => (
                    <article class="system-history__change-card">
                      <div class="system-history__change-meta">
                        <strong>
                          {t(
                            turn.role === "user"
                              ? "systemHistory.user"
                              : "systemHistory.setupAssistant",
                          )}
                        </strong>
                        <time datetime={new Date(turn.at).toISOString()}>
                          {new Date(turn.at).toLocaleString()}
                        </time>
                      </div>
                      <p class="system-history__transcript">
                        {turn.text === "<redacted secret>"
                          ? t("systemHistory.redacted")
                          : turn.text}
                      </p>
                    </article>
                  )}
                </For>
              </Show>
            </Loading>
          </Errored>
        </SettingsSection>
      </Show>
    </>
  );
}

export function SystemHistoryPage() {
  const context = useApplication();
  const gateway = projectGateway(context.gateway);
  const scope = createMemo(
    () => {
      const snapshot = gateway.read().snapshot;
      const changes = canCallGatewayMethod(snapshot, "openclaw.changes.list", "operator.admin");
      const transcript = canCallGatewayMethod(snapshot, "openclaw.chat.history", "operator.admin");
      const review = canReview(snapshot);
      return snapshot.client && (changes || transcript || review)
        ? {
            client: snapshot.client,
            profile: snapshot.selfUser?.id,
            recoveryScope: snapshot.hello?.auth?.recoveryScope,
            review,
            changes,
            transcript,
          }
        : null;
    },
    {
      equals: (a, b) =>
        a === b ||
        Boolean(
          a &&
          b &&
          a.client === b.client &&
          a.profile === b.profile &&
          a.recoveryScope === b.recoveryScope &&
          a.review === b.review &&
          a.changes === b.changes &&
          a.transcript === b.transcript,
        ),
    },
  );
  return (
    <>
      <SettingsPageHeader
        title={t("systemHistory.title")}
        subtitle={t("systemHistory.description")}
      />
      <SettingsPage>
        {/* Replacing authenticated scope retires all machine-wide read results. */}
        <Show
          when={scope()}
          keyed
          fallback={<p role="status">{t("systemHistory.accessRequired")}</p>}
        >
          {(currentScope) => <HistoryContents scope={currentScope} />}
        </Show>
      </SettingsPage>
    </>
  );
}
