import { readMissingScopeError } from "@openclaw/gateway-client/browser";
import {
  action,
  affects,
  createMemo,
  createOptimistic,
  createSignal,
  createStore,
  Errored,
  isPending,
  Loading,
  onSettled,
  refresh,
  Show,
} from "solid-js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { CronScratchGetResult, CronScratchSetResult } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import { readGatewayOperatorAccess } from "../../app/operator-access.ts";
import { ErrorDetails } from "../../components/config-error.tsx";
import { Icon } from "../../components/solid/icon.tsx";
import { registerCronEnglish } from "../../i18n/locales/en-cron.ts";
import { redactToolDetail } from "../../lib/browser-redact.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { useGatewayPage } from "../../lib/reactive/gateway-page.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";

registerEnglishCatalog(registerCronEnglish);

type Props = {
  jobId: string;
  gateway: ApplicationContext["gateway"] | null;
  getRetired: () => Promise<void>;
};
type Scope = { jobId: string; gateway: ApplicationContext["gateway"]; owner: number };

export function CronScratchEditor(props: Props) {
  let lifetime = Promise.withResolvers<void>();
  const retire = () => {
    lifetime.resolve();
    lifetime = Promise.withResolvers<void>();
  };
  let resumeSave: (() => void) | undefined;
  const page = useGatewayPage({
    getGateway: () => props.gateway,
    invalidateRequests: retire,
    ensureInitialData: () => resumeSave?.(),
    onSnapshot: ({ snapshot }) => {
      if (!readGatewayOperatorAccess(snapshot).canAdmin) {
        retire();
        page.invalidate();
      }
    },
  });
  onSettled(() => retire);
  const scope = createMemo<Scope | null>(
    () => {
      const gateway = props.gateway;
      return gateway &&
        gateway === page.gateway &&
        !page.snapshot?.accessLost &&
        readGatewayOperatorAccess(page.snapshot).canAdmin
        ? { gateway, jobId: props.jobId, owner: gatewayPresentationScope(gateway).key }
        : null;
    },
    {
      equals: (a, b) => a?.gateway === b?.gateway && a?.jobId === b?.jobId && a?.owner === b?.owner,
    },
  );
  return (
    <openclaw-cron-scratch-editor>
      <Show when={scope()} keyed>
        {(owner) => (
          <ScratchFields
            scope={owner}
            connected={page.connected}
            getRetired={props.getRetired}
            getConnectionRetired={() => lifetime.promise}
            readEpoch={page.readEpoch}
            onResume={(resume) => (resumeSave = resume)}
            isCurrent={() =>
              props.gateway === owner.gateway &&
              props.jobId === owner.jobId &&
              gatewayPresentationScope(owner.gateway).key === owner.owner &&
              owner.gateway.snapshot.phase === "connected" &&
              readGatewayOperatorAccess(owner.gateway.snapshot).canAdmin
            }
          />
        )}
      </Show>
    </openclaw-cron-scratch-editor>
  );
}

function ScratchFields(props: {
  scope: Scope;
  connected: boolean;
  isCurrent: () => boolean;
  getRetired: () => Promise<void>;
  getConnectionRetired: () => Promise<void>;
  readEpoch: () => number;
  onResume: (resume: () => void) => void;
}) {
  const [view, setView] = createStore<{
    snapshot: CronScratchGetResult | null;
    draft: string;
    message: string;
    conflict: boolean;
    redacted: boolean;
  }>({
    snapshot: null,
    draft: "",
    message: "",
    conflict: false,
    redacted: false,
  });
  const [receipt, setReceipt] = createSignal<{
    completion: Promise<void>;
    failureCopy: "loadFailed" | "reloadFailed" | "saveUnconfirmed" | "removeUnconfirmed";
  }>();
  const read = createMemo(() => receipt()?.completion);
  const readResult = () => {
    read();
    return null;
  };
  let pending = false;
  let unanswered: string | null | undefined;
  let disposed = false;
  onSettled(() => {
    props.onResume(() => {
      if (unanswered !== undefined) {
        void save(unanswered);
      }
    });
    return () => {
      disposed = true;
    };
  });
  const sizeBytes = createMemo(() => new TextEncoder().encode(view.draft).length);
  const snapshotRead = createMemo(() => view.snapshot);
  const [saving, setSaving] = createOptimistic(false);
  const disabled = () => saving() || isPending(read) || !props.connected || view.conflict;
  const isCurrent = () => !disposed && props.isCurrent();
  const presentSave = action(function* (
    result: Promise<void>,
    retired: Promise<void>,
    ownsPresentation: () => boolean,
  ) {
    if (ownsPresentation()) {
      setSaving(true);
      affects(snapshotRead);
    }
    yield Promise.race([result.catch(() => undefined), retired]);
    if (ownsPresentation()) {
      yield refresh(snapshotRead);
    }
  });

  async function save(content: string | null) {
    const lifetime = props.getRetired();
    const connectionLifetime = props.getConnectionRetired();
    const ownsPresentation = () =>
      isCurrent() &&
      props.getRetired() === lifetime &&
      props.getConnectionRetired() === connectionLifetime;
    const result = request(content);
    if (!result) {
      return;
    }
    await Promise.resolve();
    return presentSave(result, Promise.race([lifetime, connectionLifetime]), ownsPresentation);
  }

  function request(content?: string | null) {
    const client = props.scope.gateway.snapshot.client;
    const snapshot = view.snapshot;
    const isSave = content !== undefined;
    if (!client || !props.scope.jobId || pending || !isCurrent()) {
      return undefined;
    }
    if (isSave && (!snapshot || view.conflict)) {
      return undefined;
    }
    if (typeof content === "string" && view.redacted) {
      return undefined;
    }
    if (
      typeof content === "string" &&
      snapshot &&
      new TextEncoder().encode(content).length > snapshot.maxBytes
    ) {
      setView((state) => {
        state.message = t("cron.scratch.tooLarge");
      });
      return undefined;
    }
    pending = true;
    const resumed = unanswered !== undefined;
    unanswered = content;
    const epoch = props.readEpoch();
    const ownsAnswer = () => isCurrent() && props.readEpoch() === epoch;
    const readStored = () =>
      client.request<CronScratchGetResult>("cron.scratch.get", { id: props.scope.jobId });
    setView((state) => {
      state.message = "";
    });
    const completion = (async () => {
      try {
        let result: CronScratchGetResult | CronScratchSetResult = isSave
          ? await client.request<CronScratchSetResult>("cron.scratch.set", {
              id: props.scope.jobId,
              content,
              expectedRevision: snapshot?.currentRevision,
            })
          : await readStored();
        if (resumed && "reason" in result && ownsAnswer()) {
          const stored = await readStored().catch(() => null);
          result = stored && (stored.scratch?.content ?? null) === content ? stored : result;
        }
        if (!ownsAnswer()) {
          return;
        }
        if ("reason" in result) {
          setView((state) => {
            state.conflict = true;
            state.message = t("cron.scratch.conflict");
          });
          return;
        }
        const raw = result.scratch?.content ?? "";
        const draft = redactToolDetail(raw);
        setView((state) => {
          state.snapshot = {
            ...result,
            scratch: result.scratch ? { ...result.scratch, content: "" } : null,
          };
          state.draft = draft;
          state.redacted = draft !== raw;
          state.conflict = false;
          state.message = isSave
            ? t(content === null ? "cron.scratch.removed" : "cron.scratch.saved")
            : "";
        });
      } catch (error) {
        if (ownsAnswer()) {
          throw error;
        }
      } finally {
        pending = false;
        if (ownsAnswer()) {
          unanswered = undefined;
        }
      }
    })();
    void setReceipt({
      completion,
      failureCopy: isSave
        ? content === null
          ? "removeUnconfirmed"
          : "saveUnconfirmed"
        : snapshot
          ? "reloadFailed"
          : "loadFailed",
    });
    void completion.catch(() => undefined);
    return completion;
  }

  function loadScratch() {
    if (!pending && isCurrent()) {
      void request();
    }
  }

  return (
    <Loading>
      <details class="cron-scratch">
        <summary class="cron-advanced__summary">
          {t("cron.scratch.title")} <Icon name="chevronDown" />
        </summary>
        <section class="settings-section">
          <p class="settings-section__desc">{t("cron.scratch.help")}</p>
          <button
            type="button"
            class="btn btn--sm"
            disabled={saving() || isPending(read) || !props.connected}
            onClick={loadScratch}
          >
            {t(view.snapshot ? "cron.scratch.reload" : "cron.scratch.load")}
          </button>
          <Show when={snapshotRead()}>
            <Show when={!snapshotRead()?.scratch}>
              <p class="cron-help">{t("cron.scratch.empty")}</p>
            </Show>
            <label class="field">
              <span>{t("cron.scratch.content")}</span>
              <textarea
                class="settings-input mono"
                rows={8}
                value={view.draft}
                readonly={disabled() || view.redacted}
                maxlength={snapshotRead()?.maxBytes}
                onInput={(event) => {
                  const draft = event.currentTarget.value;
                  setView((state) => {
                    state.draft = draft;
                  });
                }}
              />
            </label>
            <p class="cron-help">
              {t("cron.scratch.limit", {
                bytes: String(sizeBytes()),
                max: String(snapshotRead()?.maxBytes),
              })}
            </p>
            <Show when={view.redacted}>
              <p class="cron-help">{t("cron.scratch.redacted")}</p>
            </Show>
            <button
              type="button"
              class="btn btn--sm"
              disabled={
                disabled() || view.redacted || sizeBytes() > (snapshotRead()?.maxBytes ?? 0)
              }
              onClick={() => void save(view.draft)}
            >
              {t("cron.scratch.save")}
            </button>{" "}
            <button
              type="button"
              class="btn btn--sm danger"
              disabled={disabled() || !snapshotRead()?.scratch}
              onClick={() => void save(null)}
            >
              {t("cron.scratch.clear")}
            </button>
          </Show>
          <Loading on={receipt()}>
            <Errored
              fallback={(error) => {
                const recovery = createMemo(() => {
                  const failure = error();
                  const copy = receipt()?.failureCopy;
                  return copy &&
                    failure instanceof GatewayRequestError &&
                    failure.gatewayCode === "UNAVAILABLE" &&
                    !readMissingScopeError(failure)
                    ? t(`cron.scratch.${copy}`)
                    : undefined;
                });
                const diagnostic = createMemo(() => formatUiError(error()));
                return (
                  <>
                    <p class="cron-help" role="status">
                      {recovery() ?? diagnostic()}
                    </p>
                    <Show when={recovery()}>
                      <ErrorDetails error={diagnostic()} />
                    </Show>
                  </>
                );
              }}
            >
              {readResult()}
            </Errored>
          </Loading>
          <Show when={view.message}>
            <p class="cron-help" role="status">
              {view.message}
            </p>
          </Show>
        </section>
      </details>
    </Loading>
  );
}
