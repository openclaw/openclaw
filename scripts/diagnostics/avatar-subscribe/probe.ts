import { writeFileSync } from "node:fs";

const fixture = "agent:main:current-profile-display";
type Facts = {
  stage: "prepare" | "readCurrent";
  active: boolean;
  invalidated: boolean;
  initialDiscovery: boolean;
  waitingForStorage: boolean;
  selected: boolean;
  row: "unprepared" | "absent" | "present";
};
const facts = new WeakMap<Error, Facts>();
const kinds = [
  "SessionMutationFactsUnavailableError",
  "SessionSharingAuthorityUnknownError",
  "SqliteWorkerError",
  "SqliteWorkerAdmissionTimeoutError",
  "WorkerTaskError",
  "GatewayRequestStartTimeoutError",
  "Error",
];

export function captureAvatarFacts(key: string, error: unknown, state: Facts) {
  if (key === fixture && error instanceof Error) {
    facts.set(error, state);
  }
}

export function recordAvatarRefusal(
  method: string,
  key: unknown,
  error: unknown,
  handlerStarted: boolean,
) {
  const output = process.env.OPENCLAW_CI_AVATAR_RECORD;
  if (
    process.env.GITHUB_ACTIONS !== "true" ||
    !output ||
    method !== "sessions.messages.subscribe" ||
    key !== fixture
  ) {
    return;
  }
  let state: Facts | undefined;
  const chain: string[] = [];
  let preparationLine: number | undefined;
  for (let cause = error; cause instanceof Error && chain.length < 5; cause = cause.cause) {
    state ??= facts.get(cause);
    chain.push(kinds.find((name) => name === cause.name) ?? "other");
    for (const frame of cause.stack?.split("\n").slice(1, 12) ?? []) {
      if (!frame.trimStart().startsWith("at ")) continue;
      const line = frame.match(/[/]session-sharing-preparation[.][jt]s:([0-9]{1,5}):/u)?.[1];
      if (line) {
        preparationLine ??= Number(line);
        break;
      }
    }
  }
  const record = {
    event: "avatar-subscribe-unavailable",
    handlerStarted,
    chain,
    preparationLine,
    facts: state ?? null,
  };
  writeFileSync(output, JSON.stringify(record) + "\n", { mode: 0o600 });
}
