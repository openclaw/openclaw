import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { SessionsPatchParams } from "../../packages/gateway-protocol/src/index.js";
import type { SessionEntry } from "../config/sessions.js";
import { applySessionPermissionSelection } from "../config/sessions/permission-selection.js";

/** Projects validated execution preferences; admission and commit guards remain with the patch owner. */
export function applySessionExecutionSettings(
  next: SessionEntry,
  patch: SessionsPatchParams,
  recordFullAccessConsent = false,
): string | undefined {
  if (patch.execNode === null) {
    delete next.execNode;
    delete next.execCwd;
    if (next.execHost === "node") {
      delete next.execHost;
    }
  } else if (patch.execNode !== undefined) {
    const trimmed = normalizeOptionalString(patch.execNode);
    if (!trimmed) {
      return "invalid execNode: empty";
    }
    if (trimmed !== next.execNode) {
      // A cwd belongs to one node's filesystem; never carry it across node bindings.
      delete next.execCwd;
    }
    next.execNode = trimmed;
  }
  if (patch.sandboxMode === "off") {
    if (next.sandbox === "required") {
      return "This session requires a sandbox and cannot run without one.";
    }
    next.sandboxMode = "off";
  } else if (patch.sandboxMode === null) {
    delete next.sandboxMode;
  }
  applySessionPermissionSelection(next, patch.permissionMode, recordFullAccessConsent);
  if (
    patch.nativeRuntimeConsent === null ||
    next.permissionMode !== "full" ||
    next.sandboxMode !== "off"
  ) {
    delete next.nativeRuntimeConsent;
  } else if (patch.nativeRuntimeConsent !== undefined) {
    next.nativeRuntimeConsent = patch.nativeRuntimeConsent;
  }
  return undefined;
}
