import type { MeetingOutputLoopbackHealth } from "./output-loopback-verifier.js";

export type MeetingRealtimeAudioTransportHealth = Partial<MeetingOutputLoopbackHealth> & {
  consecutiveInputErrors?: number;
  lastInputError?: string;
};

export interface MeetingRealtimeAudioTransport {
  inputAudioIsolated?: boolean;
  onFatal(handler: () => void): void;
  startInput(onAudio: (audio: Buffer) => void): void;
  drainInput?(): Buffer | undefined;
  beginOutput?(): void;
  stop(): Promise<void>;
  writeOutput(audio: Buffer): Promise<void>;
  clearOutput(): Promise<void>;
  dispose(): Promise<void>;
  getHealth?(): MeetingRealtimeAudioTransportHealth;
  startBargeInMonitor?(onBargeIn: (audio: Buffer) => boolean): void;
}
