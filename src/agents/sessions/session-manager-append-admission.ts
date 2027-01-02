import type { SessionActor } from "../../config/sessions/session-actor-contract.js";
import type { StorageWait } from "../../config/sessions/storage-wait.js";
import { sameSessionTranscriptTargetBinding } from "../../config/sessions/transcript-target-binding.js";
import {
  captureOwnedTranscriptWriteAssertion,
  getOwnedSessionTranscriptActor,
  SessionTranscriptWriterClaimReboundError,
} from "../../config/sessions/transcript-write-context.js";
import type { OpenClawAgentDatabaseOptions } from "../../state/openclaw-agent-db.js";
import type { RunToolUsageRecorder } from "../tool-usage-recorder.js";
import type { SessionManagerCore } from "./session-manager-core.js";
import {
  captureSessionManagerWriteAssertion,
  runSessionManagerWrite,
  withSessionManagerWrite,
  type SessionManagerWriteAdmission,
} from "./session-manager-write-admission.js";

type SessionManagerActorAppendAdmission = {
  actor: SessionActor;
  toolUsageRecorder?: RunToolUsageRecorder;
  storageWait?: StorageWait;
  options: OpenClawAgentDatabaseOptions;
  assertCurrent(): void;
};

export type SessionManagerAppendAdmission =
  | SessionManagerActorAppendAdmission
  | SessionManagerWriteAdmission;

export async function withSessionManagerAppend<T>(
  manager: Pick<SessionManagerCore, "getSessionTarget" | "getSessionId">,
  append: (admission?: SessionManagerAppendAdmission) => T | Promise<T>,
  nativeMaintenance = false,
  afterWriteAdmission?: (written: T) => T | Promise<T>,
): Promise<T> {
  const target = manager.getSessionTarget();
  const binding = !nativeMaintenance && target ? getOwnedSessionTranscriptActor(target) : undefined;
  if (!binding || !target || binding.actor.target.database.kind === "memory") {
    return withSessionManagerWrite(
      manager,
      append,
      afterWriteAdmission,
      nativeMaintenance ? "store" : "transcript",
    );
  }
  const { actor } = binding;
  const identity = { ...target };
  const assertManager = captureSessionManagerWriteAssertion(manager);
  const assertOwned = captureOwnedTranscriptWriteAssertion(identity);
  const assertCurrent = () => {
    assertManager?.();
    assertOwned();
    actor.assertCurrent();
    if (!sameSessionTranscriptTargetBinding(identity, manager.getSessionTarget())) {
      throw new SessionTranscriptWriterClaimReboundError();
    }
  };
  assertCurrent();
  const options = binding.database;
  return runSessionManagerWrite(manager, async () => {
    assertCurrent();
    const written = await actor.withPhase(
      "session-manager.append",
      { assertCurrent, authorize: assertCurrent },
      async () =>
        append({
          actor,
          options,
          assertCurrent,
          toolUsageRecorder: binding.toolUsageRecorder,
          storageWait: binding.storageWait,
        }),
    );
    return afterWriteAdmission ? afterWriteAdmission(written) : written;
  });
}
