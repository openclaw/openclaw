export { beginDiscordActiveTurnThreadRoute } from "./src/active-turn-thread-route.js";
export const loadDiscordDraftPreview = () =>
  import("./src/monitor/message-handler.draft-preview.js");
export { RequestClient } from "./src/internal/discord.js";
export {
  discordVoiceTranscriptsSourceProvider,
  setDiscordTranscriptsVoiceManager,
} from "./src/voice/transcripts-source.js";

export const createDiscordLoopbackRest: typeof import("./src/send.test-harness.js").createDiscordLoopbackRest =
  async (options) => {
    const harness = await import("./src/send.test-harness.js");
    return harness.createDiscordLoopbackRest(options);
  };

export const loadDiscordVoiceTestHarness = () =>
  import("./src/voice/voice-test-harness.test-support.js");

export const loadDiscordGatewayCaptureFixture = () =>
  import("./src/voice/voice-gateway-capture.test-support.js");

export const loadDiscordReadinessFixture = () => import("./src/monitor/readiness.test-support.js");

export const loadDiscordQueuedAdmissionFixture = () =>
  import("./src/monitor/message-handler.admission.test-support.js");

export { resetThreadBindingsForTests } from "./src/monitor/thread-bindings.test-support.js";
