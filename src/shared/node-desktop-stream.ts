export const NODE_DESKTOP_STREAM_COMMAND = "desktop.stream";
export const NODE_DESKTOP_ATTACH_PATH = "/node-desktop/attach";
export const NODE_PORTAL_ATTACH_PATH = "/node-portal/attach";
export const NODE_STREAM_MAX_FRAME_BYTES = 64 * 1024;

// Only these private close codes cross the reverse carrier. Neither the Mac's
// diagnostic text nor the node's WebSocket close reason is safe for the viewer.
export const NATIVE_DESKTOP_PERMISSION_EVENT = "nativeDesktopPermissionDenied";
export const NATIVE_DESKTOP_PERMISSIONS = [
  {
    code: "PERMISSION_MISSING",
    closeCode: 4403,
    guidance: "Check OpenClaw permissions on the paired Mac, then reconnect.",
  },
  {
    code: "SCREEN_RECORDING_REQUIRED",
    closeCode: 4404,
    guidance:
      "Grant OpenClaw Screen Recording on the paired Mac. If already granted, restart OpenClaw and reconnect.",
  },
  {
    code: "ACCESSIBILITY_REQUIRED",
    closeCode: 4405,
    guidance:
      "Enable OpenClaw in Accessibility on the paired Mac. If already enabled, remove and re-add it, then reconnect.",
  },
  {
    code: "EVENT_POSTING_REQUIRED",
    closeCode: 4406,
    guidance:
      "Allow OpenClaw keyboard and pointer input in Accessibility on the paired Mac. Restart OpenClaw and reconnect.",
  },
  {
    code: "COMPUTER_CONTROL_REQUIRED",
    closeCode: 4407,
    guidance: "Enable Computer Control in OpenClaw on the paired Mac, then reconnect.",
  },
  {
    code: "COMPUTER_DESKTOP_LOCKED",
    closeCode: 4408,
    guidance: "Unlock the paired Mac at its login screen, then reopen the desktop.",
  },
] as const;
