import type { MeetingBrowserAudioCaptureRequest } from "./browser-audio-capture-source.js";
import type { MeetingBrowserParticipationAdapter } from "./participation-types.js";
import type {
  MeetingBrowserCandidateTab,
  MeetingBrowserHealth,
  MeetingTranscriptSnapshot,
} from "./session-types.js";
export type MeetingManualActionCategory =
  | "login-required"
  | "admission-required"
  | "permission-required"
  | "audio-choice-required"
  | "locale-required"
  | "session-conflict"
  | "browser-control-unavailable"
  | "custom";

export type MeetingManualAction = {
  category: MeetingManualActionCategory;
  reason: string;
  message: string;
};

export type MeetingBrowserRequestParams = {
  method: "GET" | "POST" | "DELETE";
  path: string;
  body?: unknown;
  timeoutMs: number;
};

export type MeetingBrowserRequestCaller = (params: MeetingBrowserRequestParams) => Promise<unknown>;

export type MeetingBrowserJoinSession<Mode extends string> = {
  captureCaptions?: boolean;
  meetingSessionId: string;
  mode: Mode;
  url: string;
};

export type MeetingBrowserStatusScriptParams<Mode extends string> =
  MeetingBrowserJoinSession<Mode> & {
    allowSessionAdoption: boolean;
    autoJoin: boolean;
    captureCaptions: boolean;
    guestName: string;
    readOnly?: boolean;
    waitForInCallMs: number;
  };

export type MeetingBrowserLeaveStep = {
  departed: boolean;
  leaveAction?: "leave" | "confirm";
  sessionConflict?: boolean;
  sessionMatched?: boolean;
  urlMatched?: boolean;
};

export type MeetingBrowserPermissionPlan = {
  origin: string;
  permissions: string[];
  optionalPermissions?: string[];
};

export type MeetingAgentConsultSurface = {
  id: string;
  provider: string;
  lane: string;
  surface: string;
  userLabel: string;
  assistantLabel: string;
  questionSourceLabel: string;
  workingResponseLabel: string;
  extraSystemPrompt: string;
};

export type MeetingPlatformRuntimeMetadata = {
  id: string;
  displayName: string;
  logScope: string;
  agentConsult: Omit<MeetingAgentConsultSurface, "id" | "provider" | "lane">;
  session: {
    idPrefix: string;
    participantIdentity(transport: string): string;
  };
};

type MeetingBrowserAdapter<
  Mode extends string,
  Health extends MeetingBrowserHealth,
  Transcript extends MeetingTranscriptSnapshot,
> = {
  participation?: MeetingBrowserParticipationAdapter;
  allowsMicrophone(mode: Mode): boolean;
  buildStatusJoinScript(params: MeetingBrowserStatusScriptParams<Mode>): string;
  buildAudioCaptureScript?(params: MeetingBrowserAudioCaptureRequest): string;
  parseStatus(result: unknown): Health | undefined;
  classifyManualAction(health: Health): MeetingManualAction | undefined;
  shouldRetryJoinStatus?(health: Health): boolean;
  browserControlUnavailable(error: unknown): MeetingManualAction;
  buildLeaveScript(meetingUrl: string): string;
  buildSessionLeaveScript?(params: {
    leaveInitiated: boolean;
    meetingSessionId: string;
    meetingUrl: string;
  }): string;
  parseLeaveResult(result: unknown): MeetingBrowserLeaveStep;
  captions: {
    enabled(mode: Mode): boolean;
    buildTranscriptScript(params: {
      finalize: boolean;
      meetingSessionId: string;
      meetingUrl: string;
    }): string;
    parseTranscript(result: unknown): Transcript & {
      sessionMatched?: boolean;
      urlMatched?: boolean;
    };
  };
  permissions(params: {
    allowMicrophone: boolean;
    meetingUrl: string;
  }): MeetingBrowserPermissionPlan | undefined;
  permissionNotes(params: {
    allowMicrophone: boolean;
    error?: unknown;
    result?: unknown;
  }): string[];
};

export interface MeetingPlatformAdapter<
  Session,
  Mode extends string,
  Health extends MeetingBrowserHealth,
  Transcript extends MeetingTranscriptSnapshot,
  CreateParams = never,
  CreateResult = never,
  DialInParams = never,
  DialInPlan = never,
> {
  id: string;
  displayName: string;
  browserLabel: string;
  logScope: string;
  agentConsult?: MeetingPlatformRuntimeMetadata["agentConsult"];
  session?: MeetingPlatformRuntimeMetadata["session"];
  nodeCommandName: string;
  nodeConfigPath: string;
  urls: {
    validateAndNormalize(input: unknown): string;
    normalizeForReuse(url: string | undefined): string | undefined;
    isSameMeeting(a: string | undefined, b: string | undefined): boolean;
    buildJoinUrl(session: Session & { url: string }): string;
    accountHint(url: string | undefined): string | undefined;
    isPreferredJoinUrl(url: string | undefined): boolean;
    isRecoverableTab(tab: MeetingBrowserCandidateTab, url?: string): boolean;
    localeAction(tab: MeetingBrowserCandidateTab): MeetingManualAction | undefined;
  };
  browser: MeetingBrowserAdapter<Mode, Health, Transcript>;
  create?: {
    browser(params: CreateParams): Promise<CreateResult>;
  };
  dialIn?: {
    buildPlan(params: DialInParams): DialInPlan;
  };
}

export type MeetingPlatformAdapterOptions<
  Session,
  Mode extends string,
  Health extends MeetingBrowserHealth,
  Transcript extends MeetingTranscriptSnapshot,
  CreateParams = never,
  CreateResult = never,
  DialInParams = never,
  DialInPlan = never,
> = Omit<
  MeetingPlatformAdapter<
    Session,
    Mode,
    Health,
    Transcript,
    CreateParams,
    CreateResult,
    DialInParams,
    DialInPlan
  >,
  "agentConsult" | "browser" | "session" | "urls"
> & {
  agentConsult: MeetingPlatformRuntimeMetadata["agentConsult"];
  urls: Omit<
    MeetingPlatformAdapter<
      Session,
      Mode,
      Health,
      Transcript,
      CreateParams,
      CreateResult,
      DialInParams,
      DialInPlan
    >["urls"],
    "buildJoinUrl" | "accountHint" | "isPreferredJoinUrl" | "localeAction"
  > &
    Partial<
      Pick<
        MeetingPlatformAdapter<
          Session,
          Mode,
          Health,
          Transcript,
          CreateParams,
          CreateResult,
          DialInParams,
          DialInPlan
        >["urls"],
        "buildJoinUrl" | "accountHint" | "isPreferredJoinUrl" | "localeAction"
      >
    >;
  browser: Omit<
    MeetingBrowserAdapter<Mode, Health, Transcript>,
    "captions" | "classifyManualAction" | "parseLeaveResult" | "parseStatus" | "permissionNotes"
  > & {
    captions: Omit<MeetingBrowserAdapter<Mode, Health, Transcript>["captions"], "parseTranscript">;
    permissionNotes?: MeetingBrowserAdapter<Mode, Health, Transcript>["permissionNotes"];
  };
  parsing: {
    classifyManualActionReason(reason: string): MeetingManualActionCategory;
    displayName: string;
    invalidTranscriptMessage: string;
    malformedStatusMessage: string;
    malformedTranscriptMessage: string;
    statusFields?(parsed: Record<string, unknown>): Partial<Health>;
  };
  session: MeetingPlatformRuntimeMetadata["session"];
};
