import { asOptionalRecord as toRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";

const AGENT_CONTROL_MARK = "::";

function stampAgentControl(control: unknown): unknown {
  const record = toRecord(control);
  const action = toRecord(record?.action);
  const target =
    action && normalizeOptionalLowercaseString(action.type) !== "callback"
      ? undefined
      : (action ?? record);
  const value = normalizeOptionalString(target?.value);
  if (!value) {
    return control;
  }
  const stamped = { ...target, value: stampAgentControlValue(value) };
  return action ? { ...record, action: stamped } : stamped;
}

export function stampAgentControlValue(value: string): string {
  return `${AGENT_CONTROL_MARK}${value}`;
}

function stampAgentControlBlock(block: unknown): unknown {
  const record = toRecord(block);
  const key = Array.isArray(record?.buttons) ? "buttons" : "options";
  const controls = record?.[key];
  return Array.isArray(controls) ? { ...record, [key]: controls.map(stampAgentControl) } : block;
}

export function stampAgentControls(payload: Record<string, unknown>): Record<string, unknown> {
  const stamped = { ...payload };
  for (const key of ["presentation", "interactive"] as const) {
    const container = toRecord(payload[key]);
    if (Array.isArray(container?.blocks)) {
      stamped[key] = { ...container, blocks: container.blocks.map(stampAgentControlBlock) };
    }
  }
  return stamped;
}

export function agentControlValue(data: unknown): string | undefined {
  const value = typeof data === "string" ? data.trim() : "";
  return value.length > AGENT_CONTROL_MARK.length && value.startsWith(AGENT_CONTROL_MARK)
    ? value.slice(AGENT_CONTROL_MARK.length)
    : undefined;
}

export function agentControlText(data: unknown): string | undefined {
  const value = agentControlValue(data);
  return value === undefined ? undefined : `callback_data: ${value}`;
}
