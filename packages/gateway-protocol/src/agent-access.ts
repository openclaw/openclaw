export const AGENT_ACCESS = {
  default: "Default access",
  restricted: "Restricted: no OpenClaw command or file tools",
  "inherit-main": "Same as Main: may include saved credentials",
} as const;

export const AGENT_ACCESS_HELP =
  `${AGENT_ACCESS.default} (omit for Gateway defaults); ${AGENT_ACCESS.restricted} (restricted; new operator chats default to Read only); ` +
  `${AGENT_ACCESS["inherit-main"]} (inherit-main; copies Main's saved tool, sandbox and new-chat permission settings once, not later changes or command approvals).`;

export function isAccessPreset(value: unknown) {
  return value === "restricted" || value === "inherit-main";
}

export const UNKNOWN_ACCESS =
  "Unknown working access. Choose restricted, inherit-main, or omit for Default access.";
