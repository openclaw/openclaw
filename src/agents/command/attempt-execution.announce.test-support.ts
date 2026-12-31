const INDEPENDENT_SESSION_ENTRY = {
  spawnDepth: 1,
  spawnedBy: "agent:main:dashboard:creator",
  parentSessionKey: "agent:main:dashboard:creator",
  createdIndependently: true,
} as const;

export const INTER_SESSION_REPLY_POLICY_CASES = [
  ["result-required", "agent:main:subagent:completion", "discord"],
  ["optional", "agent:main:subagent:optional-result", "discord", "exec", "optional"],
  ["optional", "agent:main:direct:peer-result", "webchat", "sessions_send", "optional"],
  ["optional", "agent:main:direct:completion", "webchat"],
  ["optional", "agent:main:direct:private-completion", "telegram"],
  ["required", "agent:main:direct:peer-send", "webchat", "sessions_send"],
  ["optional", "agent:main:telegram:group:delegated", "webchat", "sessions_send"],
  [
    "result-required",
    "agent:main:dashboard:visible-child",
    "webchat",
    "sessions_send",
    undefined,
    { spawnDepth: 1 },
  ],
  [
    "required",
    "agent:main:dashboard:independent-peer",
    "webchat",
    "sessions_send",
    undefined,
    INDEPENDENT_SESSION_ENTRY,
  ],
  [
    "result-required",
    "agent:main:dashboard:independent-spawn-opening",
    "webchat",
    "sessions_spawn",
    undefined,
    INDEPENDENT_SESSION_ENTRY,
  ],
  [
    "result-required",
    "agent:main:dashboard:independent-create-opening",
    "webchat",
    "sessions_create",
    undefined,
    INDEPENDENT_SESSION_ENTRY,
  ],
] as const;
