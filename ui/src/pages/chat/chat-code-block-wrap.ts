import type { ApplicationContext } from "../../app/context-types.ts";
import {
  readProfileChatCodeBlockWrap,
  resolveProfileAppearanceProfileId,
} from "../../app/server-prefs-profile.ts";
import { patchSettings } from "../../app/settings.ts";
import { canCallGatewayMethod } from "../../lib/gateway-methods.ts";
import type { ChatThreadProps } from "./components/chat-thread-interactions.ts";

/** Bind a click to the profile that supplied the rendered preference. */
export function chatCodeBlockWrapControls(
  gateway: ApplicationContext["gateway"],
): Pick<ChatThreadProps, "codeBlockWrap" | "onCodeBlockWrapChange"> {
  const snapshot = gateway.snapshot;
  const profileId = snapshot.selfUser?.id;
  const gatewayUrl = gateway.connection.gatewayUrl;
  const codeBlockWrap = readProfileChatCodeBlockWrap(gatewayUrl, profileId);
  if (
    !profileId ||
    !canCallGatewayMethod(snapshot, "users.prefs.set", "operator.read", {
      requireAdvertisement: false,
    })
  ) {
    return { codeBlockWrap };
  }
  return {
    codeBlockWrap,
    onCodeBlockWrapChange(wrapped) {
      if (
        gateway.snapshot.selfUser?.id === profileId &&
        gateway.snapshot.client === snapshot.client &&
        gateway.connection.gatewayUrl === gatewayUrl &&
        resolveProfileAppearanceProfileId(gatewayUrl) === profileId
      ) {
        patchSettings({ gatewayUrl, chatCodeBlockWrap: wrapped }, { selectGateway: false });
      }
    },
  };
}
