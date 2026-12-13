/** Private official-plugin playback helpers without session or agent runtimes. */
export {
  calculateMulawRms,
  isRealtimeVoiceAudioAudible,
  readPcm16AudioStats,
} from "../talk/audio-energy.js";
export { createRealtimeVoiceOutputActivityTracker } from "../talk/output-activity-tracker.js";
