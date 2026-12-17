import { MEETING_AUDIO_BRIDGE_SOURCE } from "./audio-bridge-source.js";
import {
  createMeetingBrowserAudioCaptureSource,
  type MeetingBrowserAudioCaptureRequest,
} from "./browser-audio-capture-source.js";
import { createMeetingStatusCallSource } from "./status-call-source.js";
import { createMeetingStatusPreludeSource } from "./status-prejoin-source.js";

type MeetingPageScriptGlobals = {
  audioOutputs: string;
  captionArchive: string;
  captions: string;
  meeting: string;
};

const DEFAULT_MEETING_TOGGLE_STATE_FUNCTION = `(input) => {
    const pressed = String(input?.ariaPressed || "").toLowerCase();
    if (pressed === "true") return "on";
    if (pressed === "false") return "off";
    const checked = String(input?.ariaChecked ?? input?.checked ?? "").toLowerCase();
    if (checked === "true") return "on";
    if (checked === "false") return "off";
    const iconClass = String(input?.iconClass || "");
    if (input?.kind === "camera" && /videooff/i.test(iconClass)) return "off";
    if (input?.kind === "camera" && /videoon/i.test(iconClass)) return "on";
    const value = String(input?.label || "").toLowerCase().replace(/\\s+/g, " ").trim();
    if (!value) return undefined;
    if (input?.kind === "camera") {
      if (/\\bturn (?:your )?camera off\\b|\\bturn off (?:your )?camera\\b|\\bstop video\\b|\\bdisable (?:your )?(?:camera|video)\\b/.test(value)) return "on";
      if (/\\bturn (?:your )?camera on\\b|\\bturn on (?:your )?camera\\b|\\bstart video\\b|\\benable (?:your )?(?:camera|video)\\b/.test(value)) return "off";
      if (/\\b(?:camera|video) (?:is |currently )?(?:off|disabled)\\b/.test(value)) return "off";
      if (/\\b(?:camera|video) (?:is |currently )?(?:on|enabled)\\b/.test(value)) return "on";
      return undefined;
    }
    if (/^mute(?: mute)?$|\\bturn (?:your |my )?(?:microphone|mic) off\\b|\\bturn off (?:your |my )?(?:microphone|mic)\\b|\\bmute (?:your |my )?(?:microphone|mic)\\b|\\bdisable (?:your |my )?(?:microphone|mic)\\b/.test(value)) return "on";
    if (/^unmute(?: unmute)?$|\\bturn (?:your |my )?(?:microphone|mic) on\\b|\\bturn on (?:your |my )?(?:microphone|mic)\\b|\\bunmute (?:your |my )?(?:microphone|mic)\\b|\\benable (?:your |my )?(?:microphone|mic)\\b/.test(value)) return "off";
    if (/\\b(?:microphone|mic) (?:is |currently )?(?:off|muted|disabled)\\b/.test(value)) return "off";
    if (/\\b(?:microphone|mic) (?:is |currently )?(?:on|unmuted|enabled)\\b/.test(value)) return "on";
    return undefined;
  }`;

type MeetingPageIdentity = { expectedIdentity?: string; pageIdentitySource: string };
export function createMeetingPageScripts(options: {
  platform: Parameters<typeof createMeetingStatusPreludeSource>[1]["platform"] &
    Parameters<typeof createMeetingStatusCallSource>[0]["platform"];
  normalizeUrl(meetingUrl: string): string | undefined;
  pageIdentitySource(expectedIdentity?: string): string;
  selectors: Readonly<Record<string, string | readonly string[]>>;
  toggleStateFunction?(): string;
  statusPrelude: Omit<Parameters<typeof createMeetingStatusPreludeSource>[1], "platform">;
  statusCall: Omit<Parameters<typeof createMeetingStatusCallSource>[0], "platform">;
  audioOwnershipSource?(identity: MeetingPageIdentity): string;
  leave: Pick<
    Parameters<typeof createMeetingLeaveSource>[0],
    | "controlSource"
    | "departedMarkerSource"
    | "documentSetupSource"
    | "meetingStateSource"
    | "sessionMatchSource"
  >;
}) {
  const identity = (meetingUrl: string): MeetingPageIdentity => {
    const expectedIdentity = options.normalizeUrl(meetingUrl);
    return { expectedIdentity, pageIdentitySource: options.pageIdentitySource(expectedIdentity) };
  };
  return {
    audioCapture: (params: MeetingBrowserAudioCaptureRequest): string => {
      const page = identity(params.meetingUrl);
      return createMeetingBrowserAudioCaptureSource({
        ...params,
        audioOutputsGlobal: options.platform.globals.audioOutputs,
        ownershipSource:
          options.audioOwnershipSource?.(page) ??
          `
      ${page.pageIdentitySource}
      const expectedIdentity = ${JSON.stringify(page.expectedIdentity)};
      const state = ${pageGlobalSource(options.platform.globals.meeting)};
      return Boolean(expectedIdentity && state?.sessionId === sessionId &&
        state.identity === expectedIdentity && !state.leavePending &&
        (meetingIdentity(location.href) === expectedIdentity ||
          (state.inCallUrl === location.href && state.inCallControl?.isConnected)));
    `,
      });
    },
    status: (
      params: Omit<
        Parameters<typeof createMeetingStatusPreludeSource>[0],
        keyof MeetingPageIdentity | "selectors" | "toggleStateFunction"
      > & { meetingUrl: string },
    ): string =>
      createMeetingStatusPreludeSource(
        {
          ...params,
          ...identity(params.meetingUrl),
          selectors: JSON.stringify(options.selectors),
          toggleStateFunction:
            options.toggleStateFunction?.() ?? DEFAULT_MEETING_TOGGLE_STATE_FUNCTION,
        },
        { ...options.statusPrelude, platform: options.platform },
      ) + createMeetingStatusCallSource({ ...options.statusCall, platform: options.platform }),
    transcript: (meetingUrl: string, meetingSessionId: string, finalize: boolean): string =>
      createMeetingTranscriptSource({
        ...identity(meetingUrl),
        finalize,
        globals: options.platform.globals,
        meetingSessionId,
        platformDisplayName: options.platform.displayName,
      }),
    leave: (params: {
      leaveInitiated: boolean;
      meetingSessionId: string;
      meetingUrl: string;
    }): string =>
      createMeetingLeaveSource({
        ...options.leave,
        ...identity(params.meetingUrl),
        leaveInitiated: params.leaveInitiated,
        meetingSessionId: params.meetingSessionId,
        platform: options.platform,
        selectors: JSON.stringify(options.selectors),
      }),
  };
}

function pageGlobalSource(name: string): string {
  if (!/^[$A-Z_a-z][$\w]*$/u.test(name)) {
    throw new Error(`Invalid meeting page global: ${name}`);
  }
  return `window.${name}`;
}

export function createMeetingTranscriptSource(params: {
  expectedIdentity?: string;
  finalize: boolean;
  globals: Pick<MeetingPageScriptGlobals, "captionArchive" | "captions" | "meeting">;
  meetingSessionId: string;
  pageIdentitySource: string;
  platformDisplayName: string;
  transcriptMaxLines?: number;
}): string {
  const transcriptMaxLines = params.transcriptMaxLines ?? 500;
  const meetingGlobal = pageGlobalSource(params.globals.meeting);
  const captionsGlobal = pageGlobalSource(params.globals.captions);
  const captionArchiveGlobal = pageGlobalSource(params.globals.captionArchive);
  return `() => {
  ${params.pageIdentitySource}
  const expectedIdentity = ${JSON.stringify(params.expectedIdentity)};
  const expectedSessionId = ${JSON.stringify(params.meetingSessionId)};
  const currentIdentity = meetingIdentity(location.href);
  const state = ${meetingGlobal};
  const activeCaptions = ${captionsGlobal};
  const archivedCaptions = ${captionArchiveGlobal}?.[expectedSessionId];
  const captions = activeCaptions &&
      (!activeCaptions.sessionId || activeCaptions.sessionId === expectedSessionId)
    ? activeCaptions
    : archivedCaptions;
  // A same-session finalized buffer belongs to the departed call even if ${params.platformDisplayName}
  // immediately navigated this tab into another meeting before transcript pickup.
  const useFinalizedCaptions = Boolean(
    captions?.finalized === true &&
    captions?.identity === expectedIdentity &&
    (!captions?.sessionId || captions.sessionId === expectedSessionId)
  );
  const effectiveIdentity = useFinalizedCaptions
    ? captions.identity
    : currentIdentity || state?.identity || captions?.identity;
  if (!expectedIdentity || effectiveIdentity !== expectedIdentity) {
    return JSON.stringify({ urlMatched: false, droppedLines: 0, lines: [] });
  }
  if (!useFinalizedCaptions && state?.sessionId && state.sessionId !== expectedSessionId) {
    return JSON.stringify({ urlMatched: true, sessionMatched: false, droppedLines: 0, lines: [] });
  }
  if (captions?.sessionId && captions.sessionId !== expectedSessionId) {
    return JSON.stringify({ urlMatched: true, sessionMatched: false, droppedLines: 0, lines: [] });
  }
  if (${JSON.stringify(params.finalize)} && Array.isArray(captions?.visible) && captions.visible.length > 0) {
    captions.lines = Array.isArray(captions.lines) ? captions.lines : [];
    captions.lines.push(...captions.visible.map((entry) => ({
      at: entry.at,
      speaker: entry.speaker,
      text: entry.text,
    })));
    captions.visible = [];
    const excess = captions.lines.length - ${transcriptMaxLines};
    if (excess > 0) {
      captions.lines.splice(0, excess);
      captions.droppedLines = (captions.droppedLines || 0) + excess;
    }
  }
  if (${JSON.stringify(params.finalize)} && captions) {
    if (captions.settleTimer !== undefined) clearTimeout(captions.settleTimer);
    captions.settleTimer = undefined;
    captions.observer?.disconnect?.();
    captions.observer = undefined;
    captions.observerInstalled = false;
    captions.identity = expectedIdentity;
    captions.finalized = true;
    captions.finalizedAt = Date.now();
  }
  const allLines = [
    ...(Array.isArray(captions?.lines) ? captions.lines : []),
    ...(${JSON.stringify(params.finalize)} || !Array.isArray(captions?.visible) ? [] : captions.visible),
  ];
  const visibleOverflow = Math.max(0, allLines.length - ${transcriptMaxLines});
  const lines = allLines.slice(-${transcriptMaxLines});
  const result = {
    urlMatched: true,
    sessionMatched: true,
    epoch: typeof captions?.epoch === "string" ? captions.epoch : undefined,
    droppedLines: (Number.isFinite(captions?.droppedLines)
      ? Math.max(0, Math.trunc(captions.droppedLines))
      : 0) + visibleOverflow,
    lines: lines.map((line) => ({
      at: typeof line?.at === "string" ? line.at : undefined,
      speaker: typeof line?.speaker === "string" ? line.speaker : undefined,
      text: typeof line?.text === "string" ? line.text : "",
    })).filter((line) => line.text),
  };
  return JSON.stringify(result);
}`;
}

function createMeetingOwnedAudioLeaveSource(params: { audioOutputsGlobal: string }): string {
  const audioOutputsGlobal = pageGlobalSource(params.audioOutputsGlobal);
  return `const retireOwnedAudioBridges = () => {
    ${MEETING_AUDIO_BRIDGE_SOURCE}
    const entries = Array.isArray(${audioOutputsGlobal})
      ? ${audioOutputsGlobal}
      : [];
    const retained = [];
    const activeSessionId = expectedSessionId || state?.sessionId;
    for (const entry of entries) {
      const ownedByActiveSession = Boolean(
        !entry?.sessionId || (activeSessionId && entry.sessionId === activeSessionId)
      );
      if (!ownedByActiveSession) {
        retained.push(entry);
        continue;
      }
      retireAudioBridge(entry);
    }
    if (retained.length > 0) ${audioOutputsGlobal} = retained;
    else delete ${audioOutputsGlobal};
  };`;
}

export function createMeetingLeaveSource(params: {
  controlSource: string;
  departedMarkerSource: string;
  documentSetupSource?: string;
  expectedIdentity?: string;
  leaveInitiated: boolean;
  meetingSessionId: string;
  meetingStateSource?: string;
  pageIdentitySource: string;
  platform: {
    displayName: string;
    globals: Pick<MeetingPageScriptGlobals, "audioOutputs" | "meeting">;
  };
  selectors: string;
  sessionMatchSource: string;
}): string {
  const documentSetupSource = params.documentSetupSource ? `${params.documentSetupSource}\n  ` : "";
  const meetingStateSource = params.meetingStateSource
    ? `      ${params.meetingStateSource}\n`
    : "";
  const meetingGlobal = pageGlobalSource(params.platform.globals.meeting);
  return `() => {
  ${params.pageIdentitySource}
  ${documentSetupSource}const selectors = ${params.selectors};
  const expectedIdentity = ${JSON.stringify(params.expectedIdentity)};
  const expectedSessionId = ${JSON.stringify(params.meetingSessionId)};
  const leaveInitiated = ${JSON.stringify(params.leaveInitiated)};
  const currentIdentity = meetingIdentity(location.href);
  const state = ${meetingGlobal};
  const enforceSessionOwnership = Boolean(expectedSessionId);
  if (enforceSessionOwnership && state?.sessionId && state.sessionId !== expectedSessionId) {
    return JSON.stringify({ departed: false, sessionConflict: true, sessionMatched: false, urlMatched: true });
  }
  ${params.sessionMatchSource}
  const retainedLeaveOwnership = Boolean(!sessionMatched && leaveInitiated);
  if (!sessionMatched && !retainedLeaveOwnership) {
    return JSON.stringify({ departed: false, sessionMatched: false, urlMatched: true });
  }
  ${createMeetingOwnedAudioLeaveSource({
    audioOutputsGlobal: params.platform.globals.audioOutputs,
  })}
  const first = (list) => {
    for (const selector of list) {
      const node = document.querySelector(selector);
      if (!node) continue;
      return node.matches?.("button") ? node : node.querySelector?.("button") || node.closest?.("button") || node;
    }
    return undefined;
  };
  const leave = first(selectors.leave);
  const currentUrlMatches = Boolean(expectedIdentity && currentIdentity === expectedIdentity);
  ${params.controlSource}
  const preservedCallMatches = Boolean(
    expectedIdentity &&
    !currentIdentity &&
    state?.identity === expectedIdentity &&
    state?.inCallControl === leave &&
    state?.inCallUrl === location.href &&
    leave &&
    leave.isConnected !== false
  );
  const pendingLeaveMatches = Boolean(
    expectedIdentity &&
    state?.identity === expectedIdentity &&
    state?.leavePending === true &&
    state?.inCallUrl === location.href &&
    Date.now() - state?.leavePendingAt < 10_000
  );
  const rerenderPendingMatches = Boolean(
    expectedIdentity &&
    !currentIdentity &&
    state?.identity === expectedIdentity &&
    state?.inCallControl?.isConnected === false &&
    state?.inCallUrl === location.href &&
    Date.now() - state?.verifiedAt < 5_000 &&
    !leave
  );
  const meetingIdentityMatches = Boolean(
    currentUrlMatches || preservedCallMatches || pendingLeaveMatches || rerenderPendingMatches
  );
  // ${params.platform.displayName} can replace the document between our Leave click and its post-call marker.
  // Retain request ownership only while no identity or live-call control contradicts it.
  const initiatedLeaveTransitionMatches = Boolean(
    leaveInitiated &&
    !currentIdentity &&
    !leave &&
    (!state?.identity || state.identity === expectedIdentity)
  );
  if (${params.departedMarkerSource} && (meetingIdentityMatches || initiatedLeaveTransitionMatches)) {
    retireOwnedAudioBridges();
    if (sessionMatched) delete ${meetingGlobal};
    return JSON.stringify({ departed: true, sessionMatched: true, urlMatched: true });
  }
  if (!meetingIdentityMatches && !initiatedLeaveTransitionMatches) {
    return JSON.stringify({ departed: false, urlMatched: false });
  }
  if (!sessionMatched) {
    return JSON.stringify({ departed: false, urlMatched: true });
  }
  if (confirmation) {
    confirmation.click();
    return JSON.stringify({ departed: false, leaveAction: "confirm", urlMatched: true });
  }
  if (leave) {
    ${meetingGlobal} = {
      ...state,
      identity: expectedIdentity,
${meetingStateSource}      inCallControl: leave,
      inCallUrl: location.href,
      leavePending: true,
      leavePendingAt: Date.now(),
    };
    leave.click();
    return JSON.stringify({ departed: false, leaveAction: "leave", urlMatched: true });
  }
  return JSON.stringify({ departed: false, urlMatched: true });
}`;
}
