import type { EnvironmentSummary } from "@openclaw/gateway-protocol";
import type { ControlUiFocusBuildTarget } from "@openclaw/session-url-contract";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { SessionCapability } from "../../lib/sessions/session-capability.ts";
import type { DesktopFullscreen } from "../desktop-fullscreen.ts";
import type { DesktopAppLauncher } from "./desktop-app-launcher.ts";
import type { DesktopAudio } from "./desktop-audio.ts";
import type { DesktopClient } from "./desktop-client.ts";
import type { DesktopMobileKeyboard } from "./desktop-mobile-keyboard.ts";
import type { DesktopPictureInPicture } from "./desktop-picture-in-picture.ts";
import type { DesktopTarget } from "./desktop-source.ts";
import type { HostDesktopRuntimeConfig } from "./host-desktop-setup.ts";

export type DesktopPanelPresentationContext = {
  platform: "desktop" | "mobile";
  expanded?: boolean;
  onToggleExpanded?: () => void;
  openWindowHref?: string;
};

export type DesktopPanelInputs = {
  client: GatewayBrowserClient | null;
  sessions: Pick<SessionCapability, "describe"> | undefined;
  available: boolean;
  suppressed: boolean;
  documentMode: boolean;
  presentation?: DesktopPanelPresentationContext | null;
  requestedSource: DesktopTarget;
  sessionKey: string | null;
  /** Owner of a session key that names no agent. */
  sessionAgentId?: string;
  documentControl: boolean;
  basePath: string;
  suppliedEnvironments: readonly EnvironmentSummary[] | null;
  workspaceControls: boolean;
  embedded: boolean;
  presented: boolean;
  refreshOnPresentation: boolean;
  onDocumentClose: (() => void) | null;
  onFocusTargetChange:
    | ((target: Extract<ControlUiFocusBuildTarget, { kind: "desktop" }>) => void)
    | null;
  runtimeConfig: HostDesktopRuntimeConfig | null;
  desktopClientFactory: () => Pick<DesktopClient, "connect">;
};

export type DesktopPanelControls = {
  audio: DesktopAudio;
  mobileKeyboard: DesktopMobileKeyboard;
  pictureInPicture: DesktopPictureInPicture;
  launcher: DesktopAppLauncher;
  fullscreenMode: DesktopFullscreen;
};
