import { redactToolPayloadText } from "openclaw/plugin-sdk/logging-core";

const URBIT_COOKIE_REFLECTION_RE = /\burbauth-[a-z0-9~-]+=[^\s"'(),;]+/gi;

export function redactUrbitErrorText(text: string): string {
  return redactToolPayloadText(text).replace(URBIT_COOKIE_REFLECTION_RE, "***");
}
