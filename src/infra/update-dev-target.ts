import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { containsAsciiControlCharacter } from "@openclaw/normalization-core/string-normalization";
import {
  parseOpenClawSchemaVersions,
  type OpenClawSchemaVersions,
} from "../state/openclaw-schema-versions.js";

/** The first switch hands the in-place installer only the unused part of its fetched window. */
export type DevUpdateWalk = {
  older: string[];
  replayFrom?: string;
  servingSchemas?: OpenClawSchemaVersions;
};

export function devTargetRaisesSchema(
  next?: OpenClawSchemaVersions,
  before?: OpenClawSchemaVersions,
) {
  return Boolean(next && before && (next.state > before.state || next.agent > before.agent));
}

const UPDATE_DEV_TARGET_REF_ENV = "OPENCLAW_UPDATE_DEV_TARGET_REF";
const TRACKED_DEV_TARGET_PREFIX = "openclaw-dev-target:v1:";
const WALK_DEV_TARGET_PREFIX = "openclaw-dev-target:v2:";
const MAX_TARGET_PAYLOAD_LENGTH = 4096;
export const DEV_UPDATE_CANDIDATE_LIMIT = 10;

export type DevUpdateTarget =
  | { mode: "detached"; ref: string; walk?: DevUpdateWalk }
  | { mode: "tracked"; upstreamRef: string; upstreamSha: string };

export type TrackedDevUpdateTarget = Extract<DevUpdateTarget, { mode: "tracked" }>;

export function isFullGitObjectId(value: string): boolean {
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(value);
}

function isValidTargetPart(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    !/\s/u.test(value) &&
    !containsAsciiControlCharacter(value)
  );
}

function parseEncodedTarget(value: string, prefix: string): DevUpdateTarget | undefined {
  const payload = value.slice(prefix.length);
  if (!payload || payload.length > MAX_TARGET_PAYLOAD_LENGTH || !/^[A-Za-z0-9_-]+$/.test(payload)) {
    return undefined;
  }
  const json = Buffer.from(payload, "base64url").toString("utf8");
  const decoded =
    Buffer.from(json, "utf8").toString("base64url") === payload && safeParseJsonRecord(json);
  if (!decoded) {
    return undefined;
  }
  if (prefix === TRACKED_DEV_TARGET_PREFIX) {
    const { upstreamRef, upstreamSha } = decoded;
    return Object.keys(decoded).length === 2 &&
      isValidTargetPart(upstreamRef) &&
      isValidTargetPart(upstreamSha)
      ? { mode: "tracked", upstreamRef, upstreamSha }
      : undefined;
  }
  const { ref, older, replayFrom, servingSchemas } = decoded;
  const isObjectId = (id: unknown): id is string =>
    typeof id === "string" &&
    typeof ref === "string" &&
    id.length === ref.length &&
    isFullGitObjectId(id);
  const schemas = parseOpenClawSchemaVersions(servingSchemas);
  if (
    !Object.keys(decoded).every((key) =>
      ["ref", "older", "replayFrom", "servingSchemas"].includes(key),
    ) ||
    !isObjectId(ref) ||
    !Array.isArray(older) ||
    older.length === 0 ||
    older.length >= DEV_UPDATE_CANDIDATE_LIMIT ||
    !older.every(isObjectId) ||
    new Set([ref, ...older].map((id) => id.toLowerCase())).size !== older.length + 1 ||
    (replayFrom !== undefined && !isObjectId(replayFrom)) ||
    !schemas
  ) {
    return undefined;
  }
  return { mode: "detached", ref, walk: { older, replayFrom, servingSchemas: schemas } };
}

export function resolveDevUpdateTargetRevision(target: DevUpdateTarget): string {
  return target.mode === "tracked" ? target.upstreamSha : target.ref;
}

export function devUpdateTargetFromGitTarget(
  target: Pick<TrackedDevUpdateTarget, "upstreamRef" | "upstreamSha">,
): TrackedDevUpdateTarget {
  return {
    mode: "tracked",
    upstreamRef: target.upstreamRef,
    upstreamSha: target.upstreamSha,
  };
}

export function readDevUpdateTarget(): DevUpdateTarget | undefined {
  const value = process.env[UPDATE_DEV_TARGET_REF_ENV]?.trim();
  if (!value) {
    return undefined;
  }
  if (!value.includes(":") && isValidTargetPart(value)) {
    return { mode: "detached", ref: value };
  }
  const prefix = [TRACKED_DEV_TARGET_PREFIX, WALK_DEV_TARGET_PREFIX].find((candidate) =>
    value.startsWith(candidate),
  );
  const target = prefix && parseEncodedTarget(value, prefix);
  if (!target) {
    throw new Error(
      `Invalid internal ${UPDATE_DEV_TARGET_REF_ENV} contract; expected a plain Git ref or a supported target encoding.`,
    );
  }
  return target;
}

export function applyDevUpdateTargetEnv(
  env: NodeJS.ProcessEnv,
  target: DevUpdateTarget,
): NodeJS.ProcessEnv {
  const encode = (prefix: string, payload: object) =>
    prefix + Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const value =
    target.mode === "tracked"
      ? encode(TRACKED_DEV_TARGET_PREFIX, {
          upstreamRef: target.upstreamRef,
          upstreamSha: target.upstreamSha,
        })
      : target.walk
        ? encode(WALK_DEV_TARGET_PREFIX, { ref: target.ref, ...target.walk })
        : target.ref;
  return { ...env, [UPDATE_DEV_TARGET_REF_ENV]: value };
}
