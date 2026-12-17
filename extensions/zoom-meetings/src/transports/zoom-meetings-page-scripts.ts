import { MeetingPlatformAdapter } from "openclaw/plugin-sdk/meeting-runtime";
import { ZOOM_MEETING_SELECTORS } from "./zoom-meetings-selectors.js";
import { zoomMeetingStatusPrelude } from "./zoom-meetings-status-prejoin-source.js";
import { normalizeZoomMeetingUrlForReuse } from "./zoom-meetings-urls.js";

export const zoomMeetingPageScripts = MeetingPlatformAdapter.createPageScripts({
  platform: {
    audioOutputElementIdPrefix: "openclaw-zoom-audio-output-",
    manualActionReasonPrefix: "zoom",
    displayName: "Zoom",
    globals: {
      audioOutputs: "__openclawZoomAudioOutputs",
      captionArchive: "__openclawZoomCaptionArchive",
      captions: "__openclawZoomCaptions",
      meeting: "__openclawZoomMeeting",
    },
  },
  normalizeUrl: normalizeZoomMeetingUrlForReuse,
  pageIdentitySource: () => `const meetingIdentity = (rawUrl) => {
    try {
      const parsed = new URL(rawUrl);
      const host = parsed.hostname.toLowerCase();
      if (
        parsed.protocol !== "https:" ||
        !(host === "zoom.us" || host.endsWith(".zoom.us"))
      ) return undefined;
      const invitation = parsed.pathname.match(/^\\/j\\/(\\d{9,11})\\/?$/);
      const webClient = parsed.pathname.match(/^\\/wc\\/(\\d{9,11})\\/join\\/?$/);
      const meetingId = invitation?.[1] || webClient?.[1];
      return meetingId ? "zoom:" + meetingId : undefined;
    } catch { /* Invalid external URLs do not identify a meeting. */ }
    return undefined;
  };`,
  selectors: ZOOM_MEETING_SELECTORS,
  statusPrelude: zoomMeetingStatusPrelude,
  statusCall: {
    captionEnableSource: `if (!captionsFinalized && canMutateSession && inCall && !captionsEnabledNow) {
      let captionButton = first(selectors.captions);
      if (!captionButton) {
        (first(selectors.moreActions) || findTextButton(/^more$/i))?.click?.();
        await waitForUi();
        captionButton = first(selectors.captions);
      }
      if (captionButton) {
        const captionLabel = label(captionButton);
        const alreadyEnabled = captionButton.getAttribute?.("aria-checked") === "true" ||
          /hide (?:live )?captions|turn off captions/i.test(captionLabel) ||
          Boolean(firstRaw(selectors.captionsOff));
        if (!alreadyEnabled) {
          captionButton.click();
          await waitForUi();
          const showCaptions = first(selectors.captions);
          if (showCaptions && showCaptions !== captionButton && /show captions/i.test(label(showCaptions))) {
            showCaptions.click();
            await waitForUi();
          }
          const saveLanguage = findTextButton(/^save$/i);
          if (saveLanguage && /caption language/i.test(text(document.body))) {
            saveLanguage.click();
            await waitForUi();
          }
        }
        const currentCaptionButton = first(selectors.captions) || captionButton;
        const currentLabel = label(currentCaptionButton);
        captionsEnabledNow = currentCaptionButton.getAttribute?.("aria-checked") === "true" ||
          /hide (?:live )?captions|turn off captions/i.test(currentLabel) ||
          Boolean(firstRaw(selectors.captionRenderer)) ||
          Boolean(firstRaw(selectors.captionsOff));
        if (captionsEnabledNow && !alreadyEnabled) {
          notes.push("Enabled Zoom live captions for transcript capture.");
        }
      }
    }`,
    extraResultSource: "meetingEnded,",
  },
  leave: {
    controlSource: `const text = (node) => (node?.innerText || node?.textContent || "").trim();
  const findTextButton = (pattern) => [...document.querySelectorAll("button")]
    .find((button) => !button.disabled && pattern.test(text(button)));
  const confirmation = first(selectors.leaveConfirmation) ||
    findTextButton(/^leave meeting$/i);
  const postCall = !leave && (
    first(selectors.postCall) ||
    [...document.querySelectorAll(".zm-modal-body-title")]
      .find((node) => /meeting has been ended by host|you left the meeting|meeting has ended/i.test(text(node)))
  );
  let webClientHome = false;
  try {
    const currentUrl = new URL(location.href);
    webClientHome = !leave && currentUrl.hostname === "app.zoom.us" && /^\\/wc\\/?$/.test(currentUrl.pathname);
  } catch { /* An unparseable page URL is not proof of departure. */ }`,
    departedMarkerSource: "(postCall || webClientHome)",
    documentSetupSource: `const topDocument = globalThis.document;
  const document = topDocument.querySelector("#webclient")?.contentDocument || topDocument;`,
    meetingStateSource: "sessionId: expectedSessionId || state?.sessionId,",
    sessionMatchSource: `const sessionAdoptedFromUrl = Boolean(
    enforceSessionOwnership &&
    !state?.sessionId &&
    currentIdentity === expectedIdentity &&
    (!state?.identity || state.identity === expectedIdentity)
  );
  const sessionMatched = !enforceSessionOwnership ||
    state?.sessionId === expectedSessionId ||
    sessionAdoptedFromUrl;`,
  },
});
