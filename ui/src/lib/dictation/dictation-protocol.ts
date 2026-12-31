export const DICTATION_STORAGE = "dictation";
export const DICTATION_SAMPLE_RATE_HZ = 16_000;

export type DictationFile = { url: string; bytes: number; sha256: string };
export type DictationModel = {
  pack: DictationFile;
  voiceDetector: DictationFile;
  engine: DictationFile;
  code: string;
  vocabulary: string;
};
export type DictationPackFailure = "storage" | "stopped";
export type DictationWorkerRequest =
  | { type: "download"; files: DictationFile[] }
  | { type: "load"; model: DictationModel }
  | { type: "audio"; samples: Float32Array<ArrayBuffer> }
  | { type: "finish" };
export type DictationWorkerReply =
  | { type: "progress"; percent: number }
  | { type: "ready" }
  | { type: "transcript"; text: string }
  | { type: "done" }
  | { type: "failed"; reason: DictationPackFailure };
