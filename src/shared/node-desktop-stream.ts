export const NODE_DESKTOP_STREAM_COMMAND = "desktop.stream";
export const NODE_DESKTOP_ATTACH_PATH = "/node-desktop/attach";
export const NODE_PORTAL_ATTACH_PATH = "/node-portal/attach";
export const NODE_STREAM_MAX_FRAME_BYTES = 64 * 1024;

// Private reverse-carrier code. Never forward a node's raw close reason to the viewer.
export const NATIVE_DESKTOP_PERMISSION_DENIED = 4403;
export const NATIVE_DESKTOP_PERMISSION_EVENT = "nativeDesktopPermissionDenied";
