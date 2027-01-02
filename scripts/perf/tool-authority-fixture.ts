import { createAdmittedRunOperatorAuthority } from "../../src/agents/admitted-run-context.js";
import type { ReplyToolAuthorityInput } from "../../src/auto-reply/reply/reply-tool-authority.types.js";
import { captureRuntimeConfig } from "../../src/config/runtime-source-projection.js";
import { decideTurnGrant } from "../../src/gateway/operator-admission.js";

export function createToolAuthorityFixture() {
  const route = { provider: "synthetic", model: "synthetic-model" };
  const authority = createAdmittedRunOperatorAuthority({
    canonicalIdentity: null,
    profileId: "synthetic-operator",
    scopes: ["operator.read", "operator.write", "operator.admin"],
    grant: decideTurnGrant(["operator.read", "operator.write", "operator.admin"]),
  });
  const config = captureRuntimeConfig({
    plugins: {
      entries: Object.fromEntries(
        Array.from({ length: 40 }, (_, index) => [
          `synthetic-plugin-${index}`,
          { enabled: true, config: { allow: ["synthetic"] } },
        ]),
      ),
    },
    tools: { profile: "full", deny: ["synthetic-denied-tool"] },
  });
  const input: ReplyToolAuthorityInput = {
    operatorAuthority: authority,
    originatingChannel: "telegram",
    run: {
      ...route,
      config,
      sessionId: "synthetic-session",
      sessionFile: "/synthetic/session.jsonl",
      workspaceDir: "/synthetic/workspace",
      senderId: "synthetic-user",
      senderIsOwner: true,
      messageProvider: "telegram",
      permissionMode: "full",
      clientCaps: ["ui-commands"],
      gatewayUiCommandTarget: { connId: "synthetic-client", profileId: authority.profileId },
      toolBindings: { browser: { kind: "tab", targetId: "synthetic-tab" } },
    },
  };
  return { route, authority, config, input };
}
