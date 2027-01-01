import { findCodeRegions, isInsideCode } from "openclaw/plugin-sdk/text-chunking";

const AGY_NOTICE = /(?:^|\n)⚠ ?([^\n]*?)\s*$/;
const AGY_GENERATION_FAILURE_PREFIX =
  "⚠ agent executor error: generating and executing: A response attempt was discarded due to a generation error\nOutput retries exhausted after ";
const AGY_GENERATION_FAILURE_SUFFIX = " attempts";
const AGY_UNRESOLVED_MODEL =
  /^⚠ agent executor error: generating and executing: unknown model key MODEL_PLACEHOLDER_M\d+: model not found$/u;
const AGY_COMPLETION_MARKER = "<!-- GOAL_COMPLETE -->";
const AGY_BACKEND_ERROR = /^([A-Z][A-Z_]*) \(code (\d{3})\): (.+)$/;
const AGY_EXECUTOR_ERROR = /^(?:failed to construct executor|agent executor error): .+$/;
const AGY_VERIFICATION_REQUIRED = "Verification Required";
const AGY_INDIVIDUAL_QUOTA =
  /^Individual quota reached\.(?: Please upgrade your subscription to increase your limits\.)?(?: Resets in ((?=\d)(?:(\d{1,4})d)?(?:(\d{1,4})h)?(?:(\d{1,4})m)?(?:(\d{1,4})s)?)\.)?$/;

type AgyNotice = { start: number; body: string } & (
  | { kind: "backend"; code: string; status: number; message: string }
  | { kind: "quota"; countdown?: string; retryAfterSeconds: number }
  | { kind: "verification" }
  | { kind: "executor" }
);

export function findAgyNoticeStart(text: string): number | undefined {
  return AGY_NOTICE.exec(text)?.index;
}

export function findAgyNotice(
  text: string,
  request: { textStart: number; usedTools: boolean },
): AgyNotice | undefined {
  const match = AGY_NOTICE.exec(text);
  if (!match) {
    return undefined;
  }
  const start = match.index;
  const body = match[1] ?? "";
  const backend = AGY_BACKEND_ERROR.exec(body);
  if (backend) {
    const [, code = "", status, message = ""] = backend;
    return { kind: "backend", start, body, code, status: Number(status), message };
  }
  if (AGY_EXECUTOR_ERROR.test(body)) {
    return { kind: "executor", start, body };
  }
  if (text.slice(request.textStart, start).trim()) {
    return undefined;
  }
  if (body === AGY_VERIFICATION_REQUIRED && !request.usedTools) {
    return { kind: "verification", start, body };
  }
  const quota = AGY_INDIVIDUAL_QUOTA.exec(body);
  if (!quota) {
    return undefined;
  }
  const [, countdown, days, hours, minutes, seconds] = quota;
  const retryAfterSeconds =
    Number(days ?? 0) * 86_400 +
    Number(hours ?? 0) * 3_600 +
    Number(minutes ?? 0) * 60 +
    Number(seconds ?? 0);
  return { kind: "quota", start, body, countdown, retryAfterSeconds };
}

export function findAgyGenerationFailure(text: string, streaming = false) {
  const start = text.lastIndexOf("\n⚠") + 1;
  if (text[start] !== "⚠") {
    return undefined;
  }
  const notice = text.slice(start).replaceAll("\r\n", "\n").trimEnd();
  const modelUnavailable = AGY_UNRESOLVED_MODEL.test(notice);
  const [, attempts, suffix] =
    (notice.startsWith(AGY_GENERATION_FAILURE_PREFIX)
      ? /^(\d+)(.*)$/.exec(notice.slice(AGY_GENERATION_FAILURE_PREFIX.length))
      : undefined) ?? [];
  const complete = suffix === AGY_GENERATION_FAILURE_SUFFIX;
  const partial =
    streaming &&
    (AGY_GENERATION_FAILURE_PREFIX.startsWith(notice) ||
      (suffix !== undefined && AGY_GENERATION_FAILURE_SUFFIX.startsWith(suffix)));
  if ((!complete && !partial && !modelUnavailable) || isInsideCode(start, findCodeRegions(text))) {
    return undefined;
  }
  return { start, modelUnavailable, attempts: complete ? attempts : undefined };
}

export function stripAgyCompletionMarker(text: string, streaming = false): string {
  const lastLineStart = text.lastIndexOf("\n") + 1;
  if (
    !text.includes(AGY_COMPLETION_MARKER) &&
    !(streaming && text.slice(lastLineStart).trimStart().startsWith("<"))
  ) {
    return text;
  }
  let codeRegions: ReturnType<typeof findCodeRegions> | undefined;
  const visible = text.replace(/^[ \t]*<[^\r\n]*(?:\r?\n|$)/gmu, (raw: string, offset: number) => {
    const line = raw.trim();
    if (
      line !== AGY_COMPLETION_MARKER &&
      !(streaming && offset === lastLineStart && AGY_COMPLETION_MARKER.startsWith(line))
    ) {
      return raw;
    }
    codeRegions ??= findCodeRegions(text);
    return isInsideCode(offset + raw.indexOf("<"), codeRegions) ? raw : "";
  });
  return visible === text ? text : visible.trimEnd();
}

export function agyGenerationFailureMessage(
  label: string,
  failure: { modelUnavailable: boolean; attempts?: string },
): string | undefined {
  if (failure.modelUnavailable) {
    return `${label} could not resolve the selected model. Check the model selection before continuing.`;
  }
  return failure.attempts
    ? `${label} could not finish generating a response after ${failure.attempts} attempts.`
    : undefined;
}

export function agyVerificationMessage(label: string, geminiDir = "~/.gemini"): string {
  return `${label} needs Google account verification (HTTP 403). The verification link is in Antigravity's log: search ${geminiDir}/antigravity-cli/log/ for validation_url and open it in a browser signed in to that Google account.`;
}

export function findAgyTurnFailure(turn: {
  textSinceTool: string;
  lastMessage: string;
  hasMessageIds: boolean;
  usedTools: boolean;
}): string | undefined {
  const text = stripAgyCompletionMarker(turn.textSinceTool);
  const executorEligible = !turn.hasMessageIds || turn.lastMessage.trimStart().startsWith("⚠");
  const generation = executorEligible ? findAgyGenerationFailure(text) : undefined;
  const generationFailure = generation && agyGenerationFailureMessage("Antigravity", generation);
  if (generationFailure) {
    return generationFailure;
  }
  const notice = findAgyNotice(text, { textStart: 0, usedTools: turn.usedTools });
  if (
    !notice ||
    (notice.kind === "executor" && !executorEligible) ||
    isInsideCode(text.indexOf("⚠", notice.start), findCodeRegions(text))
  ) {
    return undefined;
  }
  return notice.kind === "verification" ? agyVerificationMessage("Antigravity") : notice.body;
}

export function mayBecomeAgyNotice(tail: string): boolean {
  const notice = stripAgyCompletionMarker(tail, true).trimEnd();
  return !notice.includes("\n") || findAgyGenerationFailure(notice, true) !== undefined;
}
