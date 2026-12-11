// Discord test API exposes transcript-provider fixtures without deep extension imports.
export { beginDiscordActiveTurnThreadRoute } from "./src/active-turn-thread-route.js";
export const loadDiscordDraftPreview = () =>
  import("./src/monitor/message-handler.draft-preview.js");
export { RequestClient } from "./src/internal/discord.js";
export {
  discordVoiceTranscriptsSourceProvider,
  setDiscordTranscriptsVoiceManager,
} from "./src/voice/transcripts-source.js";

// The transcript capture test loads this facade through the Gateway's plugin loader.
export const createDiscordLoopbackRest: typeof import("./src/send.test-harness.js").createDiscordLoopbackRest =
  async (options) => {
    const harness = await import("./src/send.test-harness.js");
    return harness.createDiscordLoopbackRest(options);
  };

// Voice harness mocks must remain opt-in for provider-only integration tests.
export const loadDiscordVoiceTestHarness = () =>
  import("./src/voice/voice-test-harness.test-support.js");

// Gateway capture proof keeps routing/admission real; only transport edges are substituted.
export const loadDiscordGatewayCaptureFixture = () =>
  import("./src/voice/voice-gateway-capture.test-support.js");

export const loadDiscordReadinessFixture = () => import("./src/monitor/readiness.test-support.js");

export const loadDiscordQueuedAdmissionFixture = () =>
  import("./src/monitor/message-handler.admission.test-support.js");

export const loadDiscordThreadBindingTestHarness = () =>
  import("./src/monitor/thread-bindings.lifecycle.test-support.js");
export { resetThreadBindingsForTests } from "./src/monitor/thread-bindings.test-support.js";
