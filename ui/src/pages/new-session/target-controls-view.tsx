import { createMemo, Loading, onSettled } from "solid-js";
import type { AgentSelectOption } from "../../components/agent-select-types.ts";
import type { AgentSelectElement } from "../../components/agent-select.tsx";
import { Icon } from "../../components/solid/icon.tsx";
import type { PopoverHandle } from "../../components/solid/popover.tsx";
import { registerNewSessionSetupEnglish } from "../../i18n/locales/en-new-session-setup.ts";
import { normalizeAgentTargetLabel } from "../../lib/agents/display.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { liveValue } from "../../lib/reactive/live-value.ts";
import { normalizeAgentId } from "../../lib/sessions/session-key.ts";
import * as catalog from "./catalog-target.ts";
import { CheckoutChip } from "./checkout-chip.tsx";
import type { DraftGatewayState } from "./draft-gateway-state.ts";
import "../../components/agent-select-registration.ts";
import { resolveProjectChip } from "./project-chip.ts";
import { ProjectChip } from "./project-chip.tsx";
import type { AgentSelectOptions, NewSessionPlaceControlsOptions } from "./target-controls.ts";
import { NewSessionTerminalHost } from "./terminal-start-view.tsx";
import { draftWhereChipParams, resolveWhereChip } from "./where-chip.ts";
import { WhereChip } from "./where-chip.tsx";

registerNewSessionSetupEnglish();

function CheckoutLoadingRow() {
  return (
    <span class="new-session-page__select new-session-page__checkout-loading">
      <span
        class="new-session-page__trigger new-session-page__checkout-skeleton"
        role="status"
        aria-label={t("common.loading")}
        style={{ "pointer-events": "none" }}
      >
        <span class="new-session-page__target-icon" aria-hidden="true">
          <Icon name="gitBranch" />
        </span>
        <span class="new-session-page__skeleton-bar" aria-hidden="true" style={{ width: "80px" }} />
      </span>
    </span>
  );
}

export function AgentSelect(props: {
  params: AgentSelectOptions;
  disambiguate?: boolean;
  ref?: (node: HTMLSpanElement) => void;
  focusTargetsRef?: AgentSelectElement["focusTargetsRef"];
  interactionRef?: AgentSelectElement["interactionRef"];
}) {
  const options = createMemo<AgentSelectOption[]>(() => {
    const choices = props.params.agents.map((agent) => ({
      value: normalizeAgentId(agent.id),
      label: normalizeAgentTargetLabel(agent, props.params.agentIdentity?.get(agent.id)),
      agent,
    }));
    if (!props.disambiguate) {
      return choices;
    }
    const groups = new Map<string, string[]>();
    for (const choice of choices) {
      const ids = groups.get(choice.label) ?? [];
      ids.push(choice.value);
      groups.set(choice.label, ids);
    }
    const identifiers = new Map<string, { compact: string; description?: string }>();
    const sharedPrefix = (a: string, b: string) => {
      let index = 0;
      while (index < a.length && index < b.length && a[index] === b[index]) {
        index++;
      }
      return index;
    };
    for (const ids of groups.values()) {
      if (ids.length < 2) {
        continue;
      }
      ids.sort();
      const compactIds = ids.map((id, index) => {
        const prefix = Math.max(
          sharedPrefix(id, ids[index - 1] ?? ""),
          sharedPrefix(id, ids[index + 1] ?? ""),
        );
        const end = Math.min(id.length, prefix + 6);
        if (id.length <= 24) {
          return id;
        }
        return prefix >= 16
          ? `…${id.slice(Math.max(0, prefix - 6), end)}${end < id.length ? "…" : ""}`
          : `${id.slice(0, 10)}…${id.slice(-8)}`;
      });
      if (new Set(compactIds).size !== ids.length) {
        // Use the same distinguishing positions for the entire group. A fragment
        // chosen against each ID's nearest neighbor can repeat in another pair.
        const positions: number[] = [];
        for (const [index, id] of ids.entries()) {
          for (const other of ids.slice(index + 1)) {
            if (!positions.some((position) => id[position] !== other[position])) {
              positions.push(sharedPrefix(id, other));
            }
          }
        }
        positions.sort((a, b) => a - b);
        const selectedPositions = ids.map((id) => {
          let selected = [...positions];
          for (const position of positions) {
            const remaining = selected.filter((candidate) => candidate !== position);
            if (
              ids.every(
                (other) => other === id || remaining.some((index) => id[index] !== other[index]),
              )
            ) {
              selected = remaining;
            }
          }
          return selected;
        });
        const fragment = (id: string, selected: number[]) =>
          `…${selected.map((position) => id.slice(position, position + 4) || "∅").join("…")}`;
        // Different position sets can happen to produce the same text. Merge
        // those sets until the visible fragments distinguish the whole group.
        let changed: boolean;
        do {
          changed = false;
          for (const [index, id] of ids.entries()) {
            for (let otherIndex = index + 1; otherIndex < ids.length; otherIndex++) {
              if (
                fragment(id, selectedPositions[index]!) !==
                fragment(ids[otherIndex]!, selectedPositions[otherIndex]!)
              ) {
                continue;
              }
              const merged = [
                ...new Set([...selectedPositions[index]!, ...selectedPositions[otherIndex]!]),
              ].toSorted((a, b) => a - b);
              if (
                merged.length > selectedPositions[index]!.length ||
                merged.length > selectedPositions[otherIndex]!.length
              ) {
                selectedPositions[index] = merged;
                selectedPositions[otherIndex] = merged;
                changed = true;
              }
            }
          }
        } while (changed);
        for (const [index, id] of ids.entries()) {
          compactIds[index] = fragment(id, selectedPositions[index]!);
        }
      }
      for (const [index, id] of ids.entries()) {
        const compact = compactIds[index]!;
        identifiers.set(id, { compact, description: compact === id ? undefined : id });
      }
    }
    return choices.map((choice) => ({
      value: choice.value,
      label: choice.label,
      agent: choice.agent,
      description: identifiers.get(choice.value)?.description,
      badge: identifiers.get(choice.value)?.compact,
    }));
  });
  return (
    <span class="new-session-page__select new-session-page__select--agent" ref={props.ref}>
      <openclaw-agent-select
        ref={(element) => {
          element.focusTargetsRef = props.focusTargetsRef;
          element.interactionRef = props.interactionRef;
        }}
        prop:variant={props.params.variant ?? "compact"}
        prop:identityTargetsRef={props.params.identityTargetsRef}
        prop:onIdentityTargetsChange={props.params.onIdentityTargetsChange}
        prop:options={options()}
        prop:identityById={Object.fromEntries(
          props.params.agents.flatMap((agent) => {
            const identity = props.params.agentIdentity?.get(agent.id);
            return identity ? [[agent.id, identity]] : [];
          }),
        )}
        prop:value={normalizeAgentId(props.params.agentId)}
        prop:accessibleLabel={
          options().find((option) => option.value === normalizeAgentId(props.params.agentId))?.badge
            ? `${t("newSession.agent")} (${normalizeAgentId(props.params.agentId)})`
            : t("newSession.agent")
        }
        prop:menuLabel={t("newSession.agents")}
        prop:disabled={props.params.disabled}
        prop:onSelect={props.params.onSelect}
      />
    </span>
  );
}

export function RequiredSessionPlacement(props: {
  gateway: DraftGatewayState;
  retryRef?: (button: HTMLButtonElement) => void;
  ref?: (element: HTMLSpanElement) => void;
}) {
  const profile = () =>
    props.gateway.cloudProfiles.find((candidate) => candidate.id === props.gateway.requiredProfile);
  const completion = createMemo(() => ({ promise: props.gateway.cloudProfilesRead }), {
    equals: (previous, next) => previous.promise === next.promise,
  });
  const cloudProfilesRead = createMemo(() => completion().promise?.then(() => null));
  return (
    <span
      class="new-session-page__select"
      role="status"
      data-required-placement
      ref={(element) => props.ref?.(element)}
    >
      {!props.gateway.placementPolicyReady
        ? t("newSession.placementNotReady")
        : !profile()
          ? t("newSession.requiredWorkerUnavailable")
          : t(
              profile()?.inference === "worker"
                ? "newSession.openClawWorker"
                : "newSession.requiredWorker",
            )}
      <Loading on={completion()}>
        {cloudProfilesRead()}
        {!props.gateway.placementPolicyReady || !profile() ? (
          <button
            type="button"
            class="btn btn--sm"
            ref={props.retryRef}
            onClick={() => void props.gateway.retryRequiredPlacement()}
          >
            {t("common.retry")}
          </button>
        ) : undefined}
      </Loading>
    </span>
  );
}

export function NewSessionPlaceControls(props: {
  params: NewSessionPlaceControlsOptions;
  ref?: (elements: () => readonly HTMLElement[]) => void;
}) {
  let required: HTMLSpanElement | undefined;
  let terminal: HTMLElement | undefined;
  let where: PopoverHandle | undefined;
  let workspace: HTMLDivElement | undefined;
  onSettled(() => {
    props.ref?.(() =>
      [
        required,
        terminal,
        where?.overlay.trigger?.parentElement ?? undefined,
        where?.overlay.surface,
        workspace,
      ].filter((element): element is HTMLElement => element?.isConnected === true),
    );
  });
  const folderValue = liveValue(() => props.params.place.folder);
  const view = createMemo(() => {
    const { context, data, gateway, place } = props.params;
    const browser = place.browser;
    const nativeTerminal = catalog.isTarget(data);
    const cloudProfiles = nativeTerminal ? [] : gateway.cloudProfiles;
    const workspacePath = place.workspacePath();
    const recents =
      nativeTerminal || browser.projectQuery.trim()
        ? []
        : browser.resolveProjectRecents({
            sessions: context?.sessions.state.result?.sessions ?? [],
            workspace: workspacePath,
            workspaceRoots: place.knownWorkspaceRoots(),
            isAdmin: place.isAdmin(),
          });
    const whereState = resolveWhereChip(draftWhereChipParams(place, gateway, cloudProfiles));
    const agentRoster = context?.agents.state;
    const projectLabelPending = Boolean(
      agentRoster?.agentsLoading &&
      !agentRoster.agentsList &&
      !workspacePath &&
      !place.folder &&
      !place.deviceFolder &&
      !place.freshWorkspace &&
      !browser.remoteProject &&
      !browser.projectId,
    );
    const projectState = resolveProjectChip({
      folder: place.deviceFolder?.path ?? place.folder,
      workspace: workspacePath,
      selectedProject: nativeTerminal ? undefined : browser.listedProject,
      selectedRemoteProject: browser.remoteProject,
      recents,
      projectQuery: browser.projectQuery,
      freshWorkspace: place.freshWorkspace,
    });
    return {
      nativeTerminal,
      browser,
      whereState,
      projectState,
      projectLabelPending,
      checkoutPending:
        projectLabelPending && !nativeTerminal && !place.hostedEnvironment && place.canWrite(),
    };
  });
  return (
    <>
      {props.params.place.requiredPlacement ? (
        <RequiredSessionPlacement
          gateway={props.params.gateway}
          ref={(element) => {
            required = element;
          }}
        />
      ) : (
        <>
          {view().nativeTerminal ? (
            <NewSessionTerminalHost
              ref={(element) => {
                terminal = element;
              }}
              params={{
                hosts: props.params.data?.terminalHosts,
                hostId: props.params.place.terminalHostId,
                submitting: props.params.submitting,
                onSelect: (hostId) => props.params.place.selectTerminalHost(hostId),
              }}
            />
          ) : (
            <WhereChip
              params={props.params}
              state={view().whereState}
              ref={(handle) => {
                where = handle;
              }}
            />
          )}
          <div
            ref={(element) => {
              workspace = element;
            }}
            class="new-session-page__workspace"
          >
            {props.params.place.hostedEnvironment ? (
              <span
                class="new-session-page__select new-session-page__hosted-workspace"
                title={t("newSession.hostedHint")}
              >
                {t("newSession.hostedWorkspace")}
              </span>
            ) : view().nativeTerminal && props.params.place.terminalOnNode ? (
              <label class="new-session-page__select new-session-page__menu-field">
                <span>{t("newSession.terminalNodeFolder")}</span>
                <input
                  aria-label={t("newSession.terminalNodeFolder")}
                  ref={folderValue}
                  disabled={props.params.submitting}
                  onInput={(event) => props.params.place.applyFolder(event.currentTarget.value)}
                />
              </label>
            ) : (
              <ProjectChip
                params={props.params}
                state={view().projectState}
                labelPending={view().projectLabelPending}
                nativeTerminal={view().nativeTerminal}
                focus={view().browser.projectFocus}
              />
            )}
            {(view().checkoutPending || props.params.place.checkoutVisible) &&
            !(view().nativeTerminal && props.params.place.terminalOnNode) ? (
              view().checkoutPending || props.params.place.repositoryState.checkoutPending ? (
                <CheckoutLoadingRow />
              ) : (
                <CheckoutChip params={props.params} folderLabel={view().projectState.label} />
              )
            ) : undefined}
          </div>
        </>
      )}{" "}
    </>
  );
}
