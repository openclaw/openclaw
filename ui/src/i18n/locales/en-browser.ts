import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enBrowser = {
  browser: {
    sharedWithAgent: "A shared browser for you and {agent}.",
    nativeTab: "App tab",
    remoteTab: "Agent browser tab",
    stop: "Stop loading",
    signIn: "Sign in",
    signInSwitch:
      "The agent needs you to sign in on another browser. Release control to switch to it or cancel the request.",
    signInUnavailable: "The sign-in tab isn’t available. You can cancel the request.",
    cancelSignInTitle: "Cancel sign-in?",
    cancelSignInMessage:
      "The agent will stop waiting. The tab will stay hidden from its browser tool.",
    cancelSignIn: "Cancel sign-in",
    signInAccess: "The agent’s browser tool can’t view or use this tab until you hand it back.",
    handBack: "Hand back to agent",
    loginReturned: "Tab handed back. A message is queued for the agent.",
    signInRelease:
      "Release control first. The agent’s browser tool can’t use this tab until you hand it back.",
    loginCancelled:
      "Sign-in cancelled. The requested sign-in tab stays hidden from the agent’s browser tool.",
    loginNotifyFailed: "Couldn’t notify the agent. Try again.",
    signInReleaseOther: "Release control in the other window, then hand back this tab.",
    takeControl: "Take control",
    takeControlHint: "Pause the agent’s clicks and typing. The agent can still see the page.",
    releaseControl: "Release control",
    releaseControlHint: "Release control: let the agent use this browser again",
    controlReleased:
      "Control was released after 5 minutes without input, or from another window. The agent can use this browser again.",
    controlInvalidReply: "Couldn’t confirm who has control of the browser.",
    profile: "Browser profile: {profile}",
    title: "Browser",
    chooseOption: "Choose an option",
    moreActions: "More actions",
    copyUrl: "Copy URL",
    toggle: "Toggle browser panel",
    close: "Close browser panel",
    resize: "Resize browser panel",
    newTab: "New tab",
    closeTab: "Close tab",
    untitledTab: "New tab",
    back: "Back",
    forward: "Forward",
    reload: "Reload",
    openExternal: "Open in your browser",
    openExternalTooltip: "Open in browser",
    urlPlaceholder: "Search or enter a URL",
    dockBottom: "Dock to bottom",
    dockRight: "Dock to right",
    annotate: "Annotate page",
    inspect: "Inspect element",
    annotateSend: "Add to message",
    annotateUndo: "Undo",
    annotateClear: "Clear",
    annotateDone: "Exit annotate mode",
    annotateHint: "Draw on the page, then add the markup to your message.",
    inspectName: "Name",
    inspectRole: "Role",
    inspectFocusable: "Focusable",
    loading: "Loading page…",
    notRunning: "The browser isn’t running.",
    previewUnavailable: "This browser doesn’t provide a page preview.",
    start: "Start browser",
    errors: {
      textInsertionUnconfirmed:
        "OpenClaw couldn’t confirm the text reached the page. Check the field before entering it again.\nThe text may already be in the field, even if the preview looks empty.",
      textInsertionUnsupported:
        "This browser doesn’t support inserting text this way. Use a browser managed by OpenClaw instead.\nNo text was inserted by this action.",
      requestFailed: "Couldn’t complete the browser action. Try again.\n{error}",
      tabListFailed: "Couldn’t check which tabs are open.",
      downloadFailed: "Couldn’t confirm the file was saved. Try again.\n{error}",
      downloadEmpty: "The browser didn’t return the information needed to save the file.",
      screenshotPathMissing: "The browser didn’t say where to find the screenshot.",
      screenshotFetchTimedOut: "The screenshot took too long to load.",
      screenshotFetchFailed: "The screenshot request failed (HTTP {status}).",
      screenshotReadFailed: "Your browser couldn’t read the screenshot it received.",
      screenshotDecodeFailed: "Your browser couldn’t display the screenshot it received.",
      canvasUnavailable: "Your browser couldn’t create the annotated image.",
    },
    annotatePrompt: {
      browserTarget: "Browser target: {target}",
      introTitled:
        'I annotated the page at {url} (page-reported title: "{title}") — the attached screenshot shows my markup.',
      introUntitled: "I annotated the page at {url} — the attached screenshot shows my markup.",
      region:
        "Marked region {index}: centered around {x}% across / {y}% down, spanning about {width}% × {height}% of the view.",
      moreRegions: "…plus {count} more marked region(s), all visible in the screenshot.",
      elementDetail:
        "Marked element (page-reported): {descriptor} — {width}×{height}px at ({x}, {y}).",
      outro: "Please look at the marked area and tell me what you make of it.",
    },
    address: "Page address",
    go: "Go",
    actions: "Browser actions",
    navigation: "Browser navigation",
    loadFailed: "Couldn’t load the browser view",
    newBrowserTab: "New browser tab",
    unavailable:
      "Browser control is unavailable for this connection. Reconnect with browser access.",
    navigationBlocked:
      "Browser rules block this address. Select another tab or enter an allowed address.",
    navigationCheckFailed: "Couldn’t verify this tab’s address. Select Reload to try again.",
    tabUnavailable: "This tab is no longer available. Select another tab.",
    noChatTarget: "Open a chat session first so the annotation has somewhere to go.",
    annotationLimitReached:
      "Remove a browser annotation before retrying (maximum 4 cards and 8,000 characters of generated context).",
    goToAddress: "Go to {url}",
    addressUnsupported:
      "Couldn’t open that address. Enter an HTTP or HTTPS address, or type a search.",
    inspectUnavailable:
      "Element inspection is turned off in OpenClaw. Use Annotate page to mark an area instead.",
    annotationSent: "Annotation added to the chat composer.",
    dashboardSessionShared: "You and your agent share this isolated session browser",
    dashboardShared: "You and your agent share this browser page",
    dashboardStopped: "This dashboard's browser is stopped.",
    dashboardStopping: "Browser stop is pending. Retry to finish closing its tab.",
    dashboardStop: "Stop browser",
    dashboardRetryStop: "Retry stop",
    dashboardResume: "Resume browser",
    dashboardReconnect: "Reconnect",
    dashboardUnavailable: "Connect to a Gateway with browser access to use this dashboard.",
    dashboardMissingIdentity: "Save this dashboard widget again before opening its browser.",
    dashboardInvalidReply:
      "The browser response does not match this dashboard. Reconnect and try again.",
    downloading: "Downloading…",
    downloadFile: "Download file",
    inputLabel: "Browser input: click a field in the page, then type or paste",
    manualTextCorrection: "Autocorrect is unavailable in browser control. Edit the text directly.",
    inputBlockedByDialog: "The page opened a dialog, so input after it was not sent.",
    inputDroppedAfterNavigation: "The page changed, so input typed before it loaded was not sent.",
  },
} satisfies TranslationMap;

export const registerBrowserEnglish = Object.assign(
  () => {
    const { errors, annotatePrompt, ...labels } = enBrowser.browser;
    Object.assign(en.browser, labels);
    Object.assign(en.browser.errors, errors);
    Object.assign(en.browser.annotatePrompt, annotatePrompt);
  },
  { catalog: enBrowser },
);
