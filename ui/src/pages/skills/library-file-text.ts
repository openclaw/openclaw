import type { SkillLibraryFile } from "../../../../packages/gateway-protocol/src/schema/skill-library.js";
import { base64ToBytes } from "../../lib/bytes-base64.ts";

export function libraryFileText(file: SkillLibraryFile): string | null {
  if (file.encoding !== "base64") {
    return file.content;
  }
  try {
    const bytes = base64ToBytes(file.content);
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return text.includes("\0") ? null : text;
  } catch {
    return null;
  }
}
