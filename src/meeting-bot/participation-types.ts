import type { PluginStateKeyedStore } from "../plugin-state/plugin-state-store.types.js";
import type { MeetingTranscriptLine } from "./session-types.js";

export type MeetingParticipationAction = { type: string; [key: string]: unknown };
export type MeetingParticipationRequest = {
  requestId: string;
  sourceId?: string;
  correctionOf?: string;
  action: MeetingParticipationAction;
};
export type MeetingParticipationEffectResult = {
  status: "succeeded" | "failed" | "uncertain" | "unsupported" | "rejected";
  message?: string;
  observed?: Record<string, unknown>;
  correctable?: true;
};
export type MeetingParticipationResult = MeetingParticipationEffectResult & {
  requestId: string;
  replayed?: boolean;
  correctionOf?: string;
};
export type MeetingParticipationSource = NonNullable<MeetingTranscriptLine["source"]> & {
  kind: "chat" | "caption";
  text: string;
  provenance?: NonNullable<MeetingTranscriptLine["provenance"]>;
};
export type MeetingParticipationContext = {
  sessionId: string;
  active: boolean;
  sourceOrder: number;
  capabilities: readonly string[];
  sources: Array<
    MeetingParticipationSource & { sourceId: string; order: number; replacesSourceId?: string }
  >;
};
export type MeetingParticipationAttempt = {
  kind: "meeting-participation-attempt";
  sessionId: string;
  requestId: string;
  fingerprint: string;
  sourceId?: string;
  actionType: string;
  correctionOf?: string;
  result?: MeetingParticipationResult;
};
export type MeetingBrowserParticipationAdapter = {
  capabilities: readonly string[];
  validateAction(action: MeetingParticipationAction): string | undefined;
  buildPreparationScript?(params: {
    meetingSessionId: string;
    meetingUrl: string;
    requestId: string;
    action: MeetingParticipationAction;
  }): string;
  parsePreparationResult?(
    result: unknown,
    action: MeetingParticipationAction,
  ): MeetingParticipationEffectResult;
  buildActionScript(params: {
    meetingSessionId: string;
    meetingUrl: string;
    requestId: string;
    action: MeetingParticipationAction;
  }): string;
  parseActionResult(
    result: unknown,
    action: MeetingParticipationAction,
  ): MeetingParticipationEffectResult;
};
export type MeetingParticipationOptions<TSession> = {
  store: Pick<
    PluginStateKeyedStore<MeetingParticipationAttempt>,
    "lookup" | "registerIfAbsent" | "register" | "entries" | "delete"
  >;
  capabilities(session: TSession): readonly string[];
  validateAction(action: MeetingParticipationAction): string | undefined;
  execute(
    session: TSession,
    request: MeetingParticipationRequest,
    assertCurrent: () => void,
  ): Promise<MeetingParticipationEffectResult>;
};
