import { createMemo, Show } from "solid-js";
import { normalizeAgentLabel, resolveAgentTextAvatar } from "../../lib/agents/display.ts";
import { resolveAgentAvatarUrl } from "../../lib/avatar.ts";
import { useOptionalApplication } from "../../lib/reactive/context.ts";
import { projectAgents } from "../../lib/reactive/domain-capabilities.ts";
import { defineSolidBridge, type SolidBridgeElement } from "../../lib/solid-bridge.ts";
import "../../styles/chat/agent-reference.css";
import { AgentIdentityAvatar } from "./identity-avatar.tsx";

/**
 * Shared, noninteractive presentation of one agent reference: sent bubbles, the composer chip
 * and the queue preview all draw it. The reference is text (`@<agentId>`); the roster only
 * supplies the name and avatar. Before the roster loads, the `@id` stays visible as plain text.
 * An agent that has since left the roster renders muted, with no avatar request.
 */
export function AgentReferenceLabel(props: { agentId: string; label?: string }) {
  const application = useOptionalApplication();
  const roster = application && projectAgents(application.agents);
  const agents = createMemo(() => roster?.read().agentsList?.agents);
  const agent = createMemo(() => agents()?.find((row) => row.id === props.agentId));
  const missing = () => agents() !== undefined && agent() === undefined;
  const name = () => (agent() ? normalizeAgentLabel(agent()!) : undefined);
  return (
    <>
      <Show when={agent()}>
        {(row) => (
          <span class="markdown-agent-reference__avatar" aria-hidden="true">
            <AgentIdentityAvatar
              agent={{
                id: row().id,
                name: name(),
                avatar: resolveAgentAvatarUrl(row(), null),
                textAvatar: resolveAgentTextAvatar(row(), null),
              }}
            />
          </span>
        )}
      </Show>
      <span class="markdown-agent-reference__prefix" aria-hidden={name() ? "true" : undefined}>
        @
      </span>
      <Show when={!missing()} fallback={props.agentId}>
        {name() ?? (props.label?.replace(/^@/u, "") || props.agentId)}
      </Show>
    </>
  );
}

function AgentReferenceContent(props: { agentId: string; label: string }) {
  const application = useOptionalApplication();
  const roster = application && projectAgents(application.agents);
  const missing = () => {
    const agents = roster?.read().agentsList?.agents;
    return agents !== undefined && !agents.some((row) => row.id === props.agentId);
  };
  return (
    <span
      class={["markdown-agent-reference", { "markdown-agent-reference--missing": missing() }]}
      title={`@${props.agentId}`}
    >
      <AgentReferenceLabel agentId={props.agentId} label={props.label} />
    </span>
  );
}

type AgentReferenceProperties = { agentId: string; label: string };
export type AgentReferenceElement = SolidBridgeElement<AgentReferenceProperties>;
defineSolidBridge<AgentReferenceProperties>("openclaw-agent-reference", AgentReferenceContent, {
  properties: {
    agentId: { default: "", attribute: "agent-id" },
    label: { default: "" },
  },
});

declare global {
  interface HTMLElementTagNameMap {
    "openclaw-agent-reference": AgentReferenceElement;
  }
}
