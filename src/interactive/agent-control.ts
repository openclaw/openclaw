import { asOptionalRecord as toRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";

const AGENT_CONTROL_MARK = "::";

type MapControlValue = (value: string) => string;

function mapAgentControl(control: unknown, mapValue: MapControlValue): unknown {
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
  const mapped = { ...target, value: mapValue(value) };
  return action ? { ...record, action: mapped } : mapped;
}

export function stampAgentControlValue(value: string): string {
  return `${AGENT_CONTROL_MARK}${value}`;
}

function mapAgentControlBlock(block: unknown, mapValue: MapControlValue): unknown {
  const record = toRecord(block);
  const key = Array.isArray(record?.buttons) ? "buttons" : "options";
  const controls = record?.[key];
  return Array.isArray(controls)
    ? { ...record, [key]: controls.map((control) => mapAgentControl(control, mapValue)) }
    : block;
}

function mapAgentControls(
  payload: Record<string, unknown>,
  mapValue: MapControlValue,
): Record<string, unknown> {
  const mapped = { ...payload };
  for (const key of ["presentation", "interactive"] as const) {
    const container = toRecord(payload[key]);
    if (Array.isArray(container?.blocks)) {
      mapped[key] = {
        ...container,
        blocks: container.blocks.map((block) => mapAgentControlBlock(block, mapValue)),
      };
    }
  }
  return mapped;
}

export function stampAgentControls(payload: Record<string, unknown>): Record<string, unknown> {
  return mapAgentControls(payload, stampAgentControlValue);
}

export function unstampAgentControls(payload: Record<string, unknown>): Record<string, unknown> {
  return mapAgentControls(payload, (value) => agentControlValue(value) ?? value);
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
