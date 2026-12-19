import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";

export type SenderLabelParams = {
  name?: string;
  username?: string;
  tag?: string;
  e164?: string;
  id?: string;
};

const OPAQUE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export function resolveSenderLabel(params: SenderLabelParams): string | null {
  const display =
    normalizeOptionalString(params.name) ??
    normalizeOptionalString(params.username) ??
    normalizeOptionalString(params.tag) ??
    "";
  const idPart = normalizeOptionalString(params.e164) ?? normalizeOptionalString(params.id) ?? "";
  if (display && idPart && display !== idPart && !OPAQUE_UUID_RE.test(idPart)) {
    return `${display} (${idPart})`;
  }
  return display || idPart || null;
}
