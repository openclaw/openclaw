import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enTerminal = {
  terminal: {
    title: en.terminal.title,
    availableSessions: "Available sessions",
    inputLabel: "Terminal input",
    sendInput: "Send terminal input",
    cursorLeft: "Move cursor left",
    cursorRight: "Move cursor right",
    cursorUp: "Move cursor up",
    cursorDown: "Move cursor down",
    paste: "Paste",
    returnKey: "Return",
    pasteRequiresHttps: "Paste requires a secure connection. Open the Control UI over HTTPS.",
    pasteUnsafe: "Paste blocked. Remove terminal control characters and copy the text again.",
    pasteFailed: "Couldn’t read the clipboard. Check clipboard access and try again.",
    closeSessionTitle: "Close this terminal session?",
    closeSessionMessage: "Its running process will end.",
    sessionsLabel: "Sessions",
    addFilesLabel: "Add files",
    copiedToClipboard: "Copied to clipboard",
    toggle: en.terminal.toggle,
    open: en.terminal.open,
    openWindow: "Open terminal in new window",
    openWindowTooltip: "Open in new window",
    hide: "Hide terminal",
    resize: "Resize terminal panel",
    newSession: "New terminal session",
    addFiles: "Add files to terminal",
    dropFiles: "Drop files to add them",
    uploadProgress: "Uploading {current} of {total}",
    uploadFailed: "Couldn’t finish adding files to the terminal.",
    retryUpload: "Retry",
    insertUploadedPaths: "Insert uploaded paths",
    uploadExpired: "Uploaded files may have expired. Cancel this batch and choose the files again.",
    closeSession: "Close terminal session",
    sessions: "Terminal sessions",
    refreshSessions: "Refresh",
    loadingSessions: "Loading sessions…",
    noSessions: "No terminal sessions yet.",
    currentSession: "current",
    sessionAttached: "attached",
    attachSession: "Attach session",
    attachFailed: "Couldn’t connect to this terminal session. Try again.",
    deliveryFailed:
      "Couldn’t confirm input delivery. Check the terminal before reconnecting and trying again.",
    inputPaused:
      "Terminal input is paused. Wait for the connection to recover before sending input.",
    startCancelled: en.terminal.startCancelled,
    connecting: "Connecting to session…",
    connectionTimedOut: "The terminal session didn’t become ready in time.",
    refreshRequired: "OpenClaw updated. Reload this page to continue the terminal action.",
    tabLabel: "shell {n}",
    tabHint: "{agent} · {cwd}",
    agentOwnedBadge: "agent",
    exited: "exited",
    exitedCode: "exited ({code})",
    exitedSignal: "exited (signal {signal})",
    detached: "detached",
    dockBottom: "Dock to bottom",
    dockRight: "Dock to right",
    dockMain: "Fill main content area",
    dockMode: "Terminal panel position",
    unavailable: en.terminal.unavailable,
    unusableSession:
      "The Gateway didn’t provide the information needed to open this terminal session.",
    uploadTooLarge: "Couldn’t upload {file}. Choose a file no larger than 16 MiB.",
    uploadUnsafeCmdPath:
      "OpenClaw can’t insert this path into Command Prompt because it contains % or !. Select Cancel to clear the batch.",
    uploadUnsupportedShell:
      "OpenClaw can’t insert uploaded file paths into {shell}. Select Cancel to clear the batch.",
    uploadInvalidNativePath:
      "OpenClaw can’t use the path returned for this file. Select Cancel to clear the batch.",
  },
} satisfies TranslationMap;

export const registerTerminalEnglish = Object.assign(
  () => {
    Object.assign(en.terminal, enTerminal.terminal);
  },
  { catalog: enTerminal },
);
