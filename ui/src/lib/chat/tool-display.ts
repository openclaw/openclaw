import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { unwrapToolCallForDisplay } from "../../../../src/agents/tool-display-call.js";
import {
  resolveToolDetailForArgs,
  type ToolDisplaySpec,
} from "../../../../src/agents/tool-display-common.js";
import { TOOL_DISPLAY_CONFIG } from "../../../../src/agents/tool-display-detail-config.js";
import type { ToolDetailMode } from "../../../../src/agents/tool-display-exec.js";
import { shortenHomePath } from "../path-display.ts";
import { resolveToolDisplayIdentity } from "./tool-display-identity.ts";

type ToolDisplay = {
  name: string;
  icon: ReturnType<typeof resolveToolDisplayIdentity>["icon"];
  label: string;
  detail?: string;
};

const FALLBACK = TOOL_DISPLAY_CONFIG.fallback;
const TOOL_MAP: Record<string, ToolDisplaySpec> = TOOL_DISPLAY_CONFIG.tools;

export function resolveToolDisplay(params: {
  name?: string;
  args?: unknown;
  detailMode?: ToolDetailMode;
}): ToolDisplay {
  const call = unwrapToolCallForDisplay({ name: params.name, args: params.args });
  const { name, label, icon } = resolveToolDisplayIdentity(call.name);
  const key = normalizeLowercaseStringOrEmpty(name);
  const spec = TOOL_MAP[key];
  let detail = resolveToolDetailForArgs({
    toolKey: key,
    args: call.args,
    spec,
    fallbackDetailKeys: FALLBACK.detailKeys,
    detailMode: "first",
    toolDetailMode: params.detailMode,
    detailCoerce: { includeFalsy: true },
  });

  if (detail) {
    detail = shortenHomePath(detail);
  }

  return {
    name,
    icon,
    label,
    detail,
  };
}

export function formatToolDetail(display: ToolDisplay): string | undefined {
  return display.detail ? `with ${display.detail}` : undefined;
}
