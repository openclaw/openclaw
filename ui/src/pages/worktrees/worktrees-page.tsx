import {
  action,
  createMemo,
  createOptimistic,
  Errored,
  For,
  latest,
  Loading,
  Show,
} from "solid-js";
import { titleForRoute } from "../../app-navigation.ts";
import { HubPageHeader } from "../../components/solid/hub-page-header.tsx";
import { iconButtonClass, IconButton } from "../../components/solid/icon-button.tsx";
import { Icon } from "../../components/solid/icon.tsx";
import { AgentIdentityAvatar } from "../../components/solid/identity-avatar.tsx";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { Menu } from "../../components/solid/menu.tsx";
import { SessionOwnerChip } from "../../components/solid/session-owner-chip.tsx";
import { SettingsPage, SettingsRow, SettingsSection } from "../../components/solid/settings-ui.tsx";
import { SettingsWorkspace } from "../../components/solid/settings-workspace.tsx";
import { normalizeAgentLabel, resolveAgentTextAvatar } from "../../lib/agents/display.ts";
import { resolveAgentAvatarUrl } from "../../lib/avatar.ts";
import { copyToClipboard } from "../../lib/clipboard.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { formatCompactMs, formatRelativeTimestamp } from "../../lib/format.ts";
import { handleNavigationClick } from "../../lib/navigation-click.ts";
import { pathDisplayName } from "../../lib/path-display.ts";
import { focusProgrammatically } from "../../lib/programmatic-focus.ts";
import { projectAgentRowContext } from "../../lib/reactive/agent-row-context.ts";
import { projectCallbackOwner } from "../../lib/reactive/callback-owner.ts";
import { useApplication, useOptionalApplication } from "../../lib/reactive/context.ts";
import { useGatewayPage } from "../../lib/reactive/gateway-page.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { resolveSessionDisplayName } from "../../lib/session-display.ts";
import {
  resolveSessionNavigationAgentId,
  resolveSessionPreferredFace,
  sessionNavigationTarget,
} from "../../lib/sessions/route-navigation.ts";
import {
  normalizeDefaultMainSessionAliasForUi,
  parseAgentSessionKey,
  resolveUiConfiguredMainKey,
} from "../../lib/sessions/session-key.ts";
import { showToast } from "../../lib/toast.ts";
import { sessionHubTabs, type SessionHubTab } from "../sessions/session-hub-tabs.ts";
import { SessionSkeletonRows } from "../sessions/session-skeleton-rows.tsx";
import "../../styles/settings.css";
import "../../styles/hub-tabs.css";
import "../../styles/sessions.css";
import { WorktreeReferenceChoice } from "./reference-choice.tsx";
import { cleanupReason, WorktreesModel } from "./worktrees-model.ts";

const WORKTREES_DOCS_URL = "https://docs.openclaw.ai/concepts/managed-worktrees";

type Worktree = WorktreesModel["records"][number];

export function WorktreesPage() {
  const context = useApplication();
  const { owner, view } = projectCallbackOwner(
    (notify) => new WorktreesModel(() => context, notify),
    (model) => model,
  );
  return <openclaw-worktrees-page>{renderWorktreesView(owner, view.read)}</openclaw-worktrees-page>;
}

export function renderWorktreesView(model: WorktreesModel, view: () => WorktreesModel) {
  model.gateway = useGatewayPage({
    getGateway: () => model.context.gateway,
    onIdentityChange: () => model.update({ records: [], listLoaded: false, error: null }),
    invalidateRequests: () => model.invalidateRequests(),
    ensureInitialData: () => void model.load(),
    onSnapshot: () => model.update(model.operatorAccess.canAdmin ? {} : { createOpen: false }),
  });

  const receipt = createMemo(() => view().listRead);
  const listRead = createMemo(() =>
    receipt().result.then(() => {
      if (!model.listLoaded && model.error) {
        throw new Error(model.error);
      }
    }),
  );
  const scope = createMemo(() => model.gateway.epoch);
  const pending = createMemo(() => {
    const epoch = scope();
    const [operation, setOperation] = createOptimistic<WorktreesModel["operation"]>(null);
    return { epoch, operation, setOperation };
  });
  const present = action(function* (
    captured: ReturnType<typeof pending>,
    operation: WorktreesModel["operation"],
    result: Promise<void>,
    retired: Promise<void>,
  ) {
    try {
      if (captured.epoch === model.gateway.readEpoch()) {
        captured.setOperation(operation);
      }
      yield Promise.race([result, retired]);
    } catch (error) {
      if (captured.epoch === model.gateway.readEpoch()) {
        model.update({ error: formatUiError(error) });
      }
    }
  });
  async function mutate(operation: WorktreesModel["operation"], task: () => Promise<void>) {
    const captured = pending();
    const retired = model.retired;
    const result = task();
    // Admission publishes synchronously before the optimistic presentation joins.
    await Promise.resolve();
    return present(captured, operation, result, retired);
  }
  const records = createMemo(() => view().records);
  const repositories = createMemo(
    () =>
      Array.from(new Set(records().map((record) => record.repoRoot)), (value) => ({
        value,
        label: pathDisplayName(value),
        description: value,
      })),
    { lazy: true },
  );
  const repoLabels = createMemo(() => {
    const paths = repositories().map(({ value }) => ({
      value,
      parts: value.split(/[\\/]+/u).filter(Boolean),
    }));
    return new Map(
      paths.map(({ value, parts }) => {
        for (let n = 1; n <= parts.length; n++) {
          const suffix = parts.slice(-n).join("/");
          if (
            !paths.some(
              (other) => other.value !== value && other.parts.slice(-n).join("/") === suffix,
            )
          ) {
            return [value, suffix] as const;
          }
        }
        return [value, value] as const;
      }),
    );
  });
  const canAdmin = createMemo(() => view().operatorAccess.canAdmin);
  const operation = createMemo(() => pending().operation() ?? view().operation);
  const busy = createMemo(() => operation() !== null || view().operationPending);

  const ownerSessions = createMemo(() => view().ownerSessions, { lazy: true });
  const fallbackAgentId = createMemo(() => resolveSessionNavigationAgentId(view().context), {
    lazy: true,
  });
  const mainKey = createMemo(
    () => {
      const { agents, gateway } = view().context;
      return resolveUiConfiguredMainKey({
        agentsList: agents.state.agentsList,
        hello: gateway.snapshot.hello,
      });
    },
    { lazy: true },
  );

  function SessionOwnerLink(props: { sessionKey: string }) {
    const row = createMemo(() =>
      ownerSessions().get(normalizeDefaultMainSessionAliasForUi(props.sessionKey)),
    );
    const face = createMemo(() => resolveSessionPreferredFace(row()));
    const target = createMemo(() =>
      sessionNavigationTarget({
        basePath: model.context.basePath,
        face: face(),
        fallbackAgentId: row()?.agentId ?? fallbackAgentId(),
        mainKey: mainKey(),
        sessionKey: props.sessionKey,
        row: row(),
        preferenceDerivedFace: true,
      }),
    );
    const resolvedTitle = createMemo(() => {
      const session = row();
      return session &&
        [session.label, session.displayName].some(
          (name) => name?.trim() && name.trim() !== session.key,
        )
        ? resolveSessionDisplayName(session.key, session)
        : undefined;
    });
    return (
      <a
        class="worktree-row__owner"
        href={target().href}
        title={resolvedTitle()}
        onClick={(event) =>
          handleNavigationClick(event, () => model.context.navigate(face(), target().options))
        }
      >
        {resolvedTitle() ?? t("worktrees.ownerSession")}
      </a>
    );
  }

  const groups = createMemo(() =>
    [
      {
        id: "active",
        label: t("common.active"),
        rows: records().filter((record) => !record.removedAt),
      },
      {
        id: "restorable",
        label: t("worktrees.restorable"),
        rows: records().filter((record) => record.removedAt),
      },
    ].filter((group) => group.rows.length > 0),
  );
  const actionsDisabled = createMemo(() => !model.gateway.connected || !canAdmin() || busy());

  function runRowAction(record: Worktree, trigger: HTMLElement | null) {
    const epoch = model.gateway.readEpoch();
    void (async () => {
      await mutate("row", () =>
        record.removedAt ? model.restore(record) : model.removeWorktree(record),
      );
      // A confirmation cannot restore its disabled invoker. Restore it
      // after refresh only if this row remains and focus hasn't moved.
      if (
        trigger &&
        epoch === model.gateway.readEpoch() &&
        trigger.isConnected &&
        document.activeElement === document.body
      ) {
        focusProgrammatically(trigger, { preventScroll: true });
      }
    })();
  }

  function WorktreeLead(props: { record: Worktree }) {
    const agents = projectAgentRowContext(useOptionalApplication());
    const owner = createMemo(() => {
      const ownerId = props.record.ownerKind === "session" ? props.record.ownerId : undefined;
      if (!ownerId) {
        return null;
      }
      const row = ownerSessions().get(normalizeDefaultMainSessionAliasForUi(ownerId));
      const id = row?.agentId ?? parseAgentSessionKey(ownerId)?.agentId ?? fallbackAgentId();
      const app = agents.read();
      const entry = app?.agents.state.agentsList?.agents.find((agent) => agent.id === id) ?? {
        id,
      };
      const identity = app?.agentIdentity.get(id);
      const actor = row?.createdActor ?? row?.owner?.actor;
      return {
        agent: {
          id,
          name: normalizeAgentLabel(entry, identity),
          avatar: resolveAgentAvatarUrl(entry, identity),
          textAvatar: resolveAgentTextAvatar(entry, identity),
        },
        creator: actor?.type === "human" && actor.id ? actor : null,
      };
    });
    return (
      <span
        class={["session-row__lead", { "session-row__lead--creator": Boolean(owner()?.creator) }]}
      >
        <Show
          when={owner()}
          fallback={
            <span
              class="identity-avatar--agent session-row__agent worktree-row__icon"
              aria-hidden="true"
            >
              <Icon name={props.record.ownerKind === "workboard" ? "kanban" : "gitBranch"} />
            </span>
          }
        >
          {(session) => (
            <>
              <Show when={session().creator}>
                {(actor) => <SessionOwnerChip owner={actor()} attribution="created" />}
              </Show>
              <AgentIdentityAvatar agent={session().agent} class="session-row__agent" />
            </>
          )}
        </Show>
      </span>
    );
  }

  function WorktreeRow(props: { record: Worktree }) {
    const record = () => props.record;
    const factsId = () => "worktree-facts-" + record().id;
    const menuId = () => "worktree-actions-" + record().id;
    const preserved = createMemo(() => record().cleanup?.state === "preserved");
    async function copy(text: string) {
      const copied = await copyToClipboard(text);
      showToast({
        severity: copied ? "success" : "error",
        message: t(copied ? "common.copied" : "common.copyFailed"),
      });
    }
    return (
      <div class="session-row-item" role="listitem">
        <div class="session-row worktree-row">
          <WorktreeLead record={record()} />
          <div class="session-row__main">
            <span class="session-row__title worktree-row__name" title={record().name}>
              <span>{record().name.slice(0, -10)}</span>
              <span>{record().name.slice(-10)}</span>
            </span>
            <span class="session-row__facts" id={factsId()}>
              <span class="session-row__fact session-row__fact--mono" title={record().branch}>
                <Icon name="gitBranch" />
                {record().branch}
              </span>
              <span class="session-row__fact" title={record().repoRoot}>
                {repoLabels().get(record().repoRoot)}
              </span>
              <Show when={record().ownerKind === "session" && record().ownerId}>
                {(key) => (
                  <span class="session-row__fact">
                    <SessionOwnerLink sessionKey={key()} />
                  </span>
                )}
              </Show>
              <Show when={record().ownerKind === "workboard"}>
                <span class="session-row__fact" title={record().ownerId}>
                  {t("worktrees.ownerWorkboard")}
                </span>
              </Show>
            </span>
          </div>
          <span class="session-row__end">
            <Show
              when={!record().removedAt}
              fallback={
                <button
                  class="btn btn--sm worktree-row__restore"
                  title={canAdmin() ? "" : t("worktrees.adminRequiredTooltip")}
                  aria-label={`${t("worktrees.restore")}: ${record().name}`}
                  aria-describedby={factsId()}
                  disabled={actionsDisabled()}
                  onClick={(event) => runRowAction(record(), event.currentTarget)}
                >
                  {t("worktrees.restore")}
                </button>
              }
            >
              <span class="session-row__state">
                <Show
                  when={record().cleanup}
                  fallback={
                    <span class="session-row__time">
                      {formatRelativeTimestamp(record().lastActiveAt, { suffix: false })}
                    </span>
                  }
                >
                  {(cleanup) => (
                    <Show
                      when={cleanup().state === "preserved"}
                      fallback={
                        <span class="session-row__time">
                          {t("worktrees.willRetryAfter", {
                            time: formatCompactMs(cleanup().nextAttemptAt),
                          })}
                        </span>
                      }
                    >
                      <span class="worktree-row__warning" title={cleanupReason(cleanup().reason)}>
                        <Icon name="circleAlert" />
                        {t("worktrees.cleanupStopped")}
                        <span class="sr-only">: {cleanupReason(cleanup().reason)}</span>
                      </span>
                    </Show>
                  )}
                </Show>
              </span>
              <span class="session-row__actions">
                <Show
                  when={preserved()}
                  fallback={
                    <IconButton
                      size={28}
                      glyph="row"
                      class="worktree-row__delete"
                      icon="trash"
                      label={`${t("common.delete")}: ${record().name}`}
                      tooltip={
                        canAdmin()
                          ? t("worktrees.snapshotAndDelete")
                          : t("worktrees.adminRequiredTooltip")
                      }
                      aria-describedby={factsId()}
                      disabled={actionsDisabled()}
                      onClick={(event) => runRowAction(record(), event.currentTarget)}
                    />
                  }
                >
                  <button
                    class="btn btn--ghost worktree-row__retry"
                    title={canAdmin() ? "" : t("worktrees.adminRequiredTooltip")}
                    aria-label={`${t("worktrees.retryCleanup")}: ${record().name}`}
                    aria-describedby={factsId()}
                    disabled={actionsDisabled()}
                    onClick={(event) => runRowAction(record(), event.currentTarget)}
                  >
                    {t("worktrees.retryCleanup")}
                  </button>
                </Show>
                <Menu
                  lazy="while-open"
                  id={menuId()}
                  label={`${t("worktrees.actions")}: ${record().name}`}
                  triggerClass={iconButtonClass({ size: 28, glyph: "row" })}
                  triggerAttributes={{ title: t("worktrees.actions") }}
                  trigger={<Icon name="moreHorizontal" />}
                  placement="bottom-end"
                  items={[
                    { id: "path", label: t("worktrees.copyPath"), icon: <Icon name="copy" /> },
                    {
                      id: "branch",
                      label: t("worktrees.copyBranch"),
                      icon: <Icon name="gitBranch" />,
                    },
                    {
                      id: "cleanup",
                      label: preserved() ? t("worktrees.retryCleanup") : t("common.delete"),
                      icon: <Icon name="trash" />,
                      variant: "danger",
                      disabled: actionsDisabled(),
                    },
                  ]}
                  onSelect={(item) => {
                    if (item.id === "path") {
                      void copy(record().path);
                    } else if (item.id === "branch") {
                      void copy(record().branch);
                    } else if (item.id === "cleanup") {
                      runRowAction(record(), document.getElementById(menuId() + ":trigger"));
                    }
                  }}
                />
              </span>
            </Show>
          </span>
        </div>
      </div>
    );
  }

  return (
    <>
      <HubPageHeader<SessionHubTab>
        active="worktrees"
        title={
          <>
            {t("tabs.sessions")}
            <span class="sr-only"> – {titleForRoute("worktrees")}</span>
          </>
        }
        tabs={sessionHubTabs("worktrees", (tab) => model.context.navigate(tab))}
        docsUrl={WORKTREES_DOCS_URL}
        class="sessions-hub-header"
      />
      <SettingsWorkspace id="sessions-hub-panel">
        <SettingsPage wide>
          <div class="sessions-hub worktrees-hub">
            <div class="sessions-controls">
              <button
                class="btn btn--ghost worktrees-cleanup"
                title={canAdmin() ? "" : t("worktrees.adminRequiredTooltip")}
                disabled={!model.gateway.connected || !canAdmin() || busy()}
                onClick={() => void mutate("gc", () => model.gc())}
              >
                {operation() === "gc" ? t("common.loading") : t("worktrees.cleanNow")}
              </button>
              <button
                class="btn primary worktrees-new"
                title={canAdmin() ? "" : t("worktrees.adminRequiredTooltip")}
                aria-expanded={view().createOpen ? "true" : "false"}
                disabled={!canAdmin() || operation() === "create"}
                onClick={() => model.toggleCreate()}
              >
                <Icon name="plus" />
                {t("worktrees.newWorktree")}
              </button>
            </div>
            <Show when={!canAdmin()}>
              <InlineAlert tone="info" role="note">
                {t("worktrees.adminRequired")}
              </InlineAlert>
            </Show>
            <Show when={view().error}>
              <InlineAlert
                tone="danger"
                role="alert"
                action={
                  <Show when={view().listLoaded && view().listFailed}>
                    <button
                      class="btn btn--sm"
                      disabled={!model.gateway.connected || busy()}
                      onClick={() => void model.load()}
                    >
                      {t("common.retry")}
                    </button>
                  </Show>
                }
              >
                {view().error}
              </InlineAlert>
            </Show>
            <Show when={view().createOpen}>
              <SettingsSection>
                <SettingsRow
                  title={t("worktrees.repo")}
                  control={
                    <WorktreeReferenceChoice
                      id="worktrees-create-repo"
                      label={t("worktrees.repo")}
                      value={view().createRepoRoot}
                      options={repositories()}
                      emptyLabel={t("worktrees.chooseRepository")}
                      customLabel={t("worktrees.customRepository")}
                      scope={scope()}
                      disabled={operation() === "create"}
                      onInput={(value) => model.setCreateRepository(value)}
                      onCommit={() => void model.loadCreateBranches()}
                    />
                  }
                />
                <SettingsRow
                  title={t("worktrees.name")}
                  control={
                    <input
                      class="settings-input"
                      type="text"
                      aria-label={t("worktrees.name")}
                      disabled={operation() === "create"}
                      placeholder={t("worktrees.namePlaceholder")}
                      value={view().createName}
                      onInput={(event) => {
                        // The input already displays this draft; only Create needs to read it.
                        model.createName = event.currentTarget.value;
                      }}
                    />
                  }
                />
                <SettingsRow
                  title={t("worktrees.baseBranch")}
                  control={
                    <>
                      <WorktreeReferenceChoice
                        id="worktrees-base-ref"
                        label={t("worktrees.baseBranch")}
                        value={view().createBaseRef}
                        options={view().createBranches.map((value) => ({ value, label: value }))}
                        emptyLabel={t("worktrees.baseBranchPlaceholder")}
                        customLabel={t("worktrees.customRef")}
                        scope={view().createRepoRoot}
                        disabled={operation() === "create"}
                        onInput={(createBaseRef) => model.update({ createBaseRef })}
                      />
                      {view().createBranchesRefreshing ? (
                        <span role="status">{t("common.refreshing")}</span>
                      ) : undefined}
                    </>
                  }
                />
                <SettingsRow
                  title={t("worktrees.newWorktree")}
                  control={
                    <button
                      class="btn btn--sm"
                      disabled={!model.gateway.connected || busy() || !view().createRepoRoot.trim()}
                      onClick={() => void mutate("create", () => model.createWorktree())}
                    >
                      {operation() === "create" ? t("common.loading") : t("common.create")}
                    </button>
                  }
                />
              </SettingsSection>
            </Show>
            <Errored
              fallback={(_error, reset) => (
                <div class="sessions-empty">
                  <button
                    class="btn"
                    onClick={() => {
                      void model.load();
                      reset();
                    }}
                  >
                    {t("common.retry")}
                  </button>
                </div>
              )}
            >
              <Loading on={latest(scope)} fallback={<SessionSkeletonRows />}>
                {(latest(listRead), null)}
                <Show
                  when={records().length > 0}
                  fallback={
                    <div class="sessions-empty" role="status" aria-live="polite">
                      <div class="sessions-empty__message">
                        <Icon name="gitBranch" />
                        <span>{t("worktrees.empty")}</span>
                      </div>
                    </div>
                  }
                >
                  <div class="session-list">
                    <For each={groups()} keyed={(group) => group.id}>
                      {(group) => (
                        <section class="session-list__group" aria-label={group().label}>
                          <div class="session-list__heading" aria-hidden="true">
                            {group().label}
                            <span class="worktrees-count">{group().rows.length}</span>
                          </div>
                          <div class="session-list__rows" role="list">
                            <For each={group().rows} keyed={(record) => record.id}>
                              {(record) => <WorktreeRow record={record()} />}
                            </For>
                          </div>
                        </section>
                      )}
                    </For>
                  </div>
                </Show>
              </Loading>
            </Errored>
          </div>
        </SettingsPage>
      </SettingsWorkspace>
    </>
  );
}
