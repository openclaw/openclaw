import type { lookup as dnsLookupCb } from "node:dns";
import type { BrowserEngineDescriptor, BrowserEngineId } from "./engines/types.js";
import type { ManagedBrowserHeadlessSource } from "./profile.types.js";

type BrowserCdpLookup = typeof dnsLookupCb;

export type BrowserTransport = "cdp" | "chrome-mcp" | "extension";

export type ProfileStatus = {
  name: string;
  transport?: BrowserTransport;
  cdpPort: number | null;
  cdpUrl: string | null;
  color: string;
  driver: "openclaw" | "existing-session" | "extension";
  running: boolean;
  tabCount: number;
  isDefault: boolean;
  isRemote: boolean;
  missingFromConfig?: boolean;
  reconcileReason?: string | null;
};

export type BrowserGraphicsAcceleration = "hardware" | "software" | "unknown";

type BrowserGraphicsDevice = {
  vendorId: number;
  deviceId: number;
  vendor: string;
  device: string;
  driverVendor: string;
  driverVersion: string;
};

export type BrowserGraphicsDiagnostics =
  | {
      status: "available";
      observedAt: number;
      acceleration: BrowserGraphicsAcceleration;
      renderer: string | null;
      vendor: string | null;
      version: string | null;
      backend: string | null;
      devices: BrowserGraphicsDevice[];
      featureStatus: Record<string, string>;
      disabledFeatures: Array<{ feature: string; status: string }>;
      driverBugWorkarounds: string[];
      videoDecoding: {
        profile: string;
        minResolution: { width: number; height: number };
        maxResolution: { width: number; height: number };
      }[];
      videoEncoding: {
        profile: string;
        maxResolution: { width: number; height: number };
        maxFramerateNumerator: number;
        maxFramerateDenominator: number;
      }[];
    }
  | {
      status: "unavailable";
      observedAt: number;
      reason: string;
    };

export type BrowserTabOwnership =
  | {
      status: "durable";
      nativeTargetId: string;
      profileFingerprint: string;
      browserInstanceFingerprint: string;
    }
  | {
      status: "non-durable";
      reason:
        | "explicit-cdp-url-required"
        | "target-marker-not-unique"
        | "target-marker-lookup-failed"
        | "target-lookup-failed"
        | "browser-identity-unavailable"
        | "browser-identity-lookup-failed";
    };

export type BrowserStatus = {
  enabled: boolean;
  profile?: string;
  driver?: "openclaw" | "existing-session" | "extension";
  engine?: BrowserEngineId;
  sessionScope?: BrowserEngineDescriptor["sessionScope"];
  screenshotFidelity?: BrowserEngineDescriptor["screenshotFidelity"];
  availableEngines?: BrowserEngineDescriptor[];
  transport?: BrowserTransport;
  running: boolean;
  cdpReady?: boolean;
  cdpHttp?: boolean;
  cdpBlockedByPolicy?: boolean;
  cdpBlockRemedy?: string;
  pageReady?: boolean;
  pid: number | null;
  cdpPort: number | null;
  cdpUrl?: string | null;
  chosenBrowser: string | null;
  detectedBrowser?: string | null;
  detectedExecutablePath?: string | null;
  detectError?: string | null;
  userDataDir: string | null;
  color: string;
  headless: boolean;
  headlessSource?: ManagedBrowserHeadlessSource;
  noSandbox?: boolean;
  executablePath?: string | null;
  attachOnly: boolean;
  graphics?: BrowserGraphicsDiagnostics | null;
};

export type BrowserTab = {
  suggestedTargetId?: string;
  targetId: string;
  tabId?: string;
  webExtensionTabId?: number;
  label?: string;
  title: string;
  url: string;
  urlUnavailableReason?: "navigation_blocked" | "navigation_check_failed";
  wsUrl?: string;
  wsLookup?: BrowserCdpLookup;
  crashed?: true;
  type?: string;
};

export type BrowserTabsResult =
  | { running: true; tabs: BrowserTab[] }
  | { running: false; tabs: [] };

export type BrowserOpenResult = BrowserTab & {
  ownership?: BrowserTabOwnership;
  resolvedProfile?: string;
};

export type { AriaSnapshotNode as SnapshotAriaNode } from "./cdp-ax.js";
