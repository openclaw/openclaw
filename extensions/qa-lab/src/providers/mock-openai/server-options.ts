export type QaMockOpenAiServerOptions = {
  host?: string;
  port?: number;
  finalOnlyMarkerPauseMs?: number;
  modelRefs?: readonly string[];
  onRequestTiming?: (timing: {
    startedAt: number;
    finishedAt: number;
    statusCode: number;
    route: string;
  }) => void;
  repeatedRequestResponsePauseMs?: number;
  repeatedRequestStalledResponsePauseMs?: number;
};
