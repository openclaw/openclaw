import { resolveMessageLocale } from "../../shared/message-locale.js";

export function buildContextOverflowRecoveryText(locale?: string): string {
  if (resolveMessageLocale(locale) === "de") {
    return "⚠️ OpenClaw konnte dieses Gespräch nicht ausreichend kürzen. Es bleibt in derselben Sitzung.\n\nWechsle vor deiner nächsten Nachricht zu einem Modell, das mehr Gesprächsverlauf verarbeiten kann.";
  }
  return (
    "⚠️ OpenClaw couldn’t shorten this chat enough to continue. The chat is still in the same session." +
    "\n\nSwitch to a model that can handle more chat history before sending another message."
  );
}
