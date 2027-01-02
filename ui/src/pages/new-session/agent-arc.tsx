import { createMemo, For, onSettled } from "solid-js";
import type { AgentIdentityResult, GatewayAgentRow } from "../../api/types.ts";
import type { PickerInteractionHandle } from "../../components/select-picker-types.ts";
import { AgentIdentityAvatar } from "../../components/solid/identity-avatar.tsx";
import { registerNewSessionSetupEnglish } from "../../i18n/locales/en-new-session-setup.ts";
import { normalizeAgentTargetLabel, resolveAgentTextAvatar } from "../../lib/agents/display.ts";
import { resolveAgentAvatarUrl } from "../../lib/avatar.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { createLayoutMeasurement } from "../../lib/reactive/layout-measurement.ts";
import { createResizeObserver } from "../../lib/reactive/observers.ts";
import { createMediaQuery } from "../../lib/reactive/platform.ts";
import { normalizeAgentId } from "../../lib/sessions/session-key.ts";
import { resolveAssistantDisplayAvatar } from "../chat/components/chat-welcome.ts";
import { createAgentArcMotion, type AgentArcMotion } from "./agent-arc-motion.ts";
import type { NewSessionPageOwner } from "./new-session-page-owner.ts";

registerNewSessionSetupEnglish();

type AgentArcControls = {
  picker?: PickerInteractionHandle;
  nameElement: () => HTMLElement | undefined;
};

type AgentArcProps = AgentArcControls & {
  agents: readonly GatewayAgentRow[];
  agentId: string;
  identityById: Record<string, AgentIdentityResult>;
  disabled: boolean;
  onSelect: (agentId: string) => void;
};

function AgentArc(props: AgentArcProps) {
  let root: HTMLDivElement | undefined;
  let tip: HTMLSpanElement | undefined;
  const faces = new Map<string, HTMLButtonElement>();
  const touch = createMediaQuery("(hover: none)");
  const reducedMotion = createMediaQuery("(prefers-reduced-motion: reduce)");
  const entries = createMemo(() =>
    props.agents.map((agent) => {
      const id = normalizeAgentId(agent.id);
      const identity = props.identityById[agent.id];
      return {
        id,
        name: normalizeAgentTargetLabel(agent, identity),
        avatar: resolveAssistantDisplayAvatar(
          {
            currentAgentId: agent.id,
            assistantAvatar: resolveAgentTextAvatar(agent, identity),
            assistantAvatarUrl: resolveAgentAvatarUrl(agent, identity),
          },
          agent.id,
        ),
      };
    }),
  );
  const current = createMemo(() => normalizeAgentId(props.agentId));
  const currentIndex = () => entries().findIndex((entry) => entry.id === current());
  let motion: AgentArcMotion | undefined;
  onSettled(() => () => motion?.dispose());
  const layout = createMemo(() =>
    [
      touch() ? "touch" : "pointer",
      reducedMotion() ? "reduced" : "motion",
      ...entries().map((entry) => entry.id),
    ].join("\n"),
  );
  let previousLayout: string | undefined;
  // Reading offsetWidth during a commit can stall WebKitGTK while a popover is open.
  let width = 0;
  createResizeObserver(
    () => (root ? [root] : []),
    ([entry]) => {
      if (entry) {
        width = Math.round(entry.borderBoxSize?.[0]?.inlineSize ?? entry.contentRect.width);
        motion?.setWidth(width);
      }
    },
    { box: "border-box" },
  );
  createLayoutMeasurement(
    () => ({
      layout: layout(),
      index: currentIndex(),
      names: entries()
        .map((entry) => entry.name)
        .join("\n"),
      menuOpen: props.picker?.open() ?? false,
    }),
    (next) => {
      const arc = root;
      const tooltip = tip;
      if (!arc || !tooltip || !next) {
        return undefined;
      }
      return () => {
        if (previousLayout !== next.layout) {
          previousLayout = next.layout;
          motion?.dispose();
          motion = createAgentArcMotion({
            root: arc,
            tip: tooltip,
            picker: () => props.picker,
            nameElement: props.nameElement,
            touch: touch(),
            reducedMotion: reducedMotion(),
            disabled: () => props.disabled,
            name: (index) => entries()[index]?.name ?? "",
            labels: (index, centre) => {
              const name = entries()[index]?.name ?? "";
              return centre
                ? `${t("newSession.agent")}: ${name}`
                : t("newSession.switchAgent", { name });
            },
            pick: (index) => {
              const entry = entries()[index];
              if (entry && !props.disabled) {
                props.onSelect(entry.id);
              }
            },
          });
          motion.setWidth(width);
          motion.setFaces(
            entries().flatMap((entry) => faces.get(entry.id) ?? []),
            next.index,
          );
        } else {
          motion?.setCurrent(next.index);
          motion?.relabel();
        }
        motion?.setMenuOpen(next.menuOpen);
      };
    },
    { targets: () => [], measureWithoutTarget: true, changeTiming: "sync" },
  );
  return (
    <div
      ref={(element) => (root = element)}
      class="agent-chat__welcome-avatar agent-arc"
      data-touch={touch() ? "" : undefined}
      data-open="false"
    >
      <span class="agent-arc__zone" aria-hidden="true" />
      <For each={entries()} keyed={(entry) => entry.id}>
        {(entry) => (
          <button
            ref={(element) => faces.set(entry().id, element)}
            type="button"
            class="agent-arc__face"
            data-agent-id={entry().id}
            aria-haspopup={entry().id === current() ? "listbox" : undefined}
            tabindex={-1}
          >
            <AgentIdentityAvatar agent={entry().avatar} />
          </button>
        )}
      </For>
      <span class="agent-arc__hit" aria-hidden="true" />
      <span ref={(element) => (tip = element)} class="agent-arc__tip" aria-hidden="true" />
    </div>
  );
}

export function DraftAgentArc(props: AgentArcControls & { page: () => NewSessionPageOwner }) {
  const place = () => props.page().place;
  const submission = () => props.page().submission;
  return (
    <AgentArc
      picker={props.picker}
      nameElement={props.nameElement}
      agents={place().agents()}
      agentId={place().agentId}
      identityById={Object.fromEntries(
        place()
          .agents()
          .flatMap((agent) => {
            const identity = props.page().context?.agentIdentity.get(agent.id);
            return identity ? [[agent.id, identity]] : [];
          }),
      )}
      disabled={submission().submitting || Boolean(submission().pendingPlacement.sessionKey)}
      onSelect={(agentId) => place().selectAgentId(agentId)}
    />
  );
}
