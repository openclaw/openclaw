import { isIncognitoSessionKey } from "../../routing/session-key.js";
import type { MemorySessionActorOwner } from "./session-actor-memory-owner-contract.js";
import { resolveUnsuffixedSqliteTargetFromSessionStorePath } from "./session-sqlite-target-paths.js";
import { sameSessionTranscriptStorePath } from "./transcript-store-identity.js";
import {
  sameSessionTranscriptStorageEnvironment,
  sessionModelContextMemoryOwner,
  type SessionTranscriptTargetBinding,
} from "./transcript-target-binding.js";

const observedDatabase = Symbol.for("openclaw.transcript.observed-database");

type Target = SessionTranscriptTargetBinding & {
  [sessionModelContextMemoryOwner]?: MemorySessionActorOwner["identity"];
  [observedDatabase]?: {
    locator: string;
    agentId: string;
    env: SessionTranscriptTargetBinding["env"];
    path: string;
  };
};

export function observeSessionTranscriptDatabase(target: Target, path: string) {
  target[observedDatabase] = {
    locator: target.storePath,
    agentId: target.agentId,
    env: target.env,
    path,
  };
}

function observedPath(target: Target) {
  const observed = target[observedDatabase];
  return observed?.locator === target.storePath &&
    observed.agentId === target.agentId &&
    sameSessionTranscriptStorageEnvironment(observed.env, target.env)
    ? observed.path
    : undefined;
}

function selectedPath(target: Target) {
  const observed = observedPath(target);
  if (observed) {
    return observed;
  }
  const exact = resolveUnsuffixedSqliteTargetFromSessionStorePath(target.storePath);
  return exact.agentId || exact.shared ? exact.path : undefined;
}

function samePreparedSessionStore(
  left: Target,
  right: Target,
  leftDatabasePath?: string,
  rightDatabasePath?: string,
): boolean {
  if (
    left.agentId !== right.agentId ||
    left.sessionKey !== right.sessionKey ||
    !sameSessionTranscriptStorageEnvironment(left.env, right.env)
  ) {
    return false;
  }
  const a = left[sessionModelContextMemoryOwner];
  const b = right[sessionModelContextMemoryOwner];
  if (a && b) {
    return a.handle === b.handle && a.incarnation === b.incarnation;
  }
  if (a || b) {
    const other = a ? right : left;
    return !observedPath(other) && left.storePath === right.storePath;
  }
  if (isIncognitoSessionKey(left.sessionKey) && !observedPath(left) && !observedPath(right)) {
    return left.storePath === right.storePath;
  }
  const physicalLeft = leftDatabasePath ?? selectedPath(left);
  const physicalRight = rightDatabasePath ?? selectedPath(right);
  return physicalLeft && physicalRight
    ? sameSessionTranscriptStorePath(physicalLeft, physicalRight)
    : sameSessionTranscriptStorePath(left.storePath, right.storePath);
}

export function preparedSessionTargetRelation(
  left: Target,
  right: Target,
  leftDatabasePath?: string,
  rightDatabasePath?: string,
): "current" | "rotated" | "unrelated" {
  if (!samePreparedSessionStore(left, right, leftDatabasePath, rightDatabasePath)) {
    return "unrelated";
  }
  return left.sessionId === right.sessionId ? "current" : "rotated";
}
