export {
  createNativeSessionBindingLifecycle,
  createNativeSessionBindingLifecycleV2,
  type NativeSessionBindingLeaseOptions,
  type NativeSessionBindingStateStore,
  type NativeSessionBindingStateStoreV2,
} from "../agents/harness/native-session/binding-lifecycle.js";
export {
  captureNativeSessionGenerationAuthority,
  reclaimNativeSessionGeneration,
  resolveNativeSessionBinding,
  type NativeSessionGenerationOperations,
  type NativeSessionGenerationReclaimPlan,
  type NativeSessionGenerationAdoptionResult,
} from "../agents/harness/native-session/binding-generation.js";
export {
  prepareNativeSessionGenerationAuthority,
  retainNativeSessionGenerationAuthority,
  reclaimNativeSessionGenerationWithAuthority,
  resolveNativeSessionBindingWithAuthority,
  resolvePreparedNativeSessionBinding,
  type NativeSessionGenerationOperationsV2,
  type PreparedNativeSessionGenerationOperations,
  type RetainedNativeSessionGenerationAuthority,
} from "../agents/harness/native-session/binding-generation-authority.js";
export { createNativeSessionInitializationOwner } from "../agents/harness/native-session/initialization.js";

export {
  createNativeSessionBindingAuthority,
  createNativeSessionBindingScope,
  createPreparedNativeSessionBindingAuthority,
  combineNativeSessionBindingAuthority,
  combinePreparedNativeSessionBindingAuthority,
  type NativeSessionBindingAuthority,
  type PreparedNativeSessionBindingAuthority,
  type NativeSessionBindingWithCurrent,
} from "../agents/harness/native-session/binding-authority.js";
export {
  createNativeSessionCommitFinalizer,
  wrapNativeSessionDeletionMutation,
  isNativeSessionDeletionUnresolved,
} from "../agents/harness/native-session/deletion-participant.js";

export {
  type ContextHandoffRecord,
  emitContextHandoff,
  selectNativeSwitchHistory,
  withContextHandoff,
} from "../agents/harness/context-handoff.js";
export {
  HISTORY_RECOVERY_CONTEXT,
  HISTORY_RECOVERY_CONTEXT_KEY,
  HISTORY_RECOVERY_CONTEXT_BYTES,
  HISTORY_RECOVERY_CONTEXT_TOKENS,
  LEGACY_HISTORY_RECOVERY_GUIDANCE,
  hasHistoryRecoveryTools,
} from "../agents/sessions/compaction/history-recovery.js";
export {
  createTranscriptModelProjector,
  projectTranscriptForModel,
  type TranscriptModelOptions,
} from "../shared/transcript-model-context.js";
