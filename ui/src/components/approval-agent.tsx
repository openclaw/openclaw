import { createMemo } from "solid-js";
import { normalizeAgentLabel, resolveAgentTextAvatar } from "../lib/agents/display.ts";
import { resolveAgentAvatarUrl } from "../lib/avatar.ts";
import { projectAgentRowContext } from "../lib/reactive/agent-row-context.ts";
import { useOptionalApplication } from "../lib/reactive/context.ts";
import { AgentIdentityAvatar } from "./solid/identity-avatar.tsx";

export function createApprovalAgentLabel() {
  const agentContext = projectAgentRowContext(useOptionalApplication());
  const agentLabels = createMemo(() => {
    const app = agentContext.read();
    // Only settled identities for this client; get() can also read offline boot data.
    const names = new Map<string, string>();
    for (const entry of app?.agentIdentity.entries() ?? []) {
      if (entry.nameSource !== "default" && entry.name?.trim()) {
        names.set(entry.agentId, entry.name.trim());
      }
    }
    for (const agent of app?.agents.state.agentsList?.agents ?? []) {
      names.set(agent.id, normalizeAgentLabel(agent, { name: names.get(agent.id) }));
    }
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const name of names.values()) {
      if (seen.has(name)) {
        duplicates.add(name);
      }
      seen.add(name);
    }
    for (const [id, name] of names) {
      if (name !== id && duplicates.has(name)) {
        names.set(id, `${name} (${id})`);
      }
    }
    return names;
  });
  return (id: string) => agentLabels().get(id) ?? id;
}

export function ApprovalAgentAvatar(props: { agentId: string; class?: string }) {
  const context = projectAgentRowContext(useOptionalApplication());
  const avatar = createMemo(() => {
    const app = context.read();
    const agent = app?.agents.state.agentsList?.agents.find((entry) => entry.id === props.agentId);
    const hydrated = app?.agentIdentity.get(props.agentId);
    return {
      id: props.agentId,
      avatar: resolveAgentAvatarUrl(agent ?? {}, hydrated),
      textAvatar: resolveAgentTextAvatar(agent ?? {}, hydrated),
    };
  });
  return (
    <span class={["exec-approval-agent", props.class]} title={props.agentId} aria-hidden="true">
      <AgentIdentityAvatar agent={avatar()} />
    </span>
  );
}
