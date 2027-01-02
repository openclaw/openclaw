import { createMemo, onSettled } from "solid-js";
import type { AgentIdentityResult } from "../../api/types.ts";
import { resolveAgentTextAvatar } from "../../lib/agents/display.ts";
import { resolveAgentAvatarUrl } from "../../lib/avatar.ts";
import { createIdentityAvatars } from "../../lib/identity-avatar-loader.ts";
import { projectOwner } from "../../lib/reactive/projection.ts";
import { defineSolidBridge, type SolidBridgeElement } from "../../lib/solid-bridge.ts";
import type { AgentSelectOption } from "../agent-select-types.ts";
import { useAvatarGatewayContext } from "./identity-avatar-view.ts";
import { AgentOptionAvatar } from "./identity-avatar.tsx";

export type AgentAvatarProps = {
  option: AgentSelectOption;
  identity: AgentIdentityResult | null;
};

type AgentAvatarContentProps =
  | AgentAvatarProps
  | { option: AgentSelectOption; identityById: Record<string, AgentIdentityResult> };

export function AgentAvatarContent(props: AgentAvatarContentProps) {
  const gateway = useAvatarGatewayContext();
  const loader = createIdentityAvatars();
  onSettled(() => loader.connect());
  const avatarSource = projectOwner(loader, (owner) => owner);
  const avatar = createMemo(
    () => {
      gateway();
      const agent = props.option.agent;
      const identity = "identity" in props ? props.identity : agent && props.identityById[agent.id];
      const url = agent ? resolveAgentAvatarUrl(agent, identity) : null;
      if (url) {
        avatarSource.revision();
      }
      return loader.withActiveRoutes(() => ({
        image: url ? loader.resolve(url) : null,
        textAvatar: agent ? resolveAgentTextAvatar(agent, identity) : null,
        onError: url ? loader.imageErrorHandler(url) : undefined,
      }));
    },
    {
      equals: (previous, next) =>
        previous.image === next.image &&
        previous.textAvatar === next.textAvatar &&
        previous.onError === next.onError,
    },
  );

  return <AgentOptionAvatar option={props.option} avatar={avatar()} />;
}

export const AgentAvatar = defineSolidBridge<AgentAvatarProps>(
  "openclaw-agent-avatar",
  AgentAvatarContent,
  {
    properties: {
      option: { default: { value: "", label: "" }, attribute: false },
      identity: { default: null, attribute: false },
    },
  },
);

export type AgentAvatarElement = SolidBridgeElement<AgentAvatarProps>;

declare global {
  interface HTMLElementTagNameMap {
    "openclaw-agent-avatar": AgentAvatarElement;
  }
}
