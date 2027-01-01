import { clampPositiveTimerTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { asNullableRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import type { BrowserRequestTimeoutSource } from "../browser-proxy-timeouts.js";
import {
  resolveOptionalBrowserOpenTabTimeoutMs,
  resolveBrowserOpenTabRequestTimeoutMs,
  resolveBrowserSnapshotRequestDefaultMs,
} from "./act-policy.js";
import {
  browserClientTimeout,
  postBrowserJson,
  requestBrowserJson,
  type BrowserClientTarget,
} from "./client-request.js";
import type {
  BrowserOpenResult,
  BrowserStatus,
  BrowserTabsResult,
  BrowserTransport,
  ProfileStatus,
  SnapshotAriaNode,
} from "./client.types.js";
import type { BrowserDoctorReport } from "./doctor.js";
import type { RoleSnapshotResult } from "./pw-role-snapshot.js";
import type { AnnotationItem } from "./screenshot-annotate.js";
import type {
  ImportSystemProfileResult as BrowserImportProfileResult,
  ImportSystemProfileParams,
  SystemProfileInfo,
} from "./system-profiles.js";

export type {
  ImportSystemProfileResult as BrowserImportProfileResult,
  SystemProfileInfo,
} from "./system-profiles.js";

export type {
  BrowserStatus,
  BrowserTab,
  BrowserTabsResult,
  ProfileStatus,
} from "./client.types.js";
export type { BrowserDoctorReport } from "./doctor.js";

const BROWSER_STATUS_REQUEST_TIMEOUT_MS = 7_500;
const BROWSER_DOCTOR_REQUEST_TIMEOUT_MS = 7_500;
const BROWSER_DEEP_DOCTOR_REQUEST_TIMEOUT_MS = 10_000;

type BrowserClientTimeoutOptions = {
  timeoutMs?: number;
  signal?: AbortSignal;
};

type BrowserClientProfileOptions = BrowserClientTimeoutOptions & {
  profile?: string;
};

async function sendProfilePost(
  baseUrl: BrowserClientTarget,
  path: string,
  opts: BrowserClientProfileOptions | undefined,
): Promise<void> {
  await requestBrowserJson(baseUrl, path, {
    profile: opts?.profile,
    method: "POST",
    timeoutMs: browserClientTimeout(
      baseUrl,
      opts?.timeoutMs,
      resolveTimeoutMs("plugin.browser.client.profile-management", 15000),
    ),
    signal: opts?.signal,
  });
}

export type BrowserResetProfileResult = {
  ok: true;
  moved: boolean;
  from: string;
  to?: string;
};

export type SnapshotResult = {
  ok: true;
  targetId: string;
  url: string;
  truncated?: boolean;
  blockedByDialog?: boolean;
  browserState?: unknown;
} & (
  | {
      format: "aria";
      nodes: SnapshotAriaNode[];
    }
  | {
      format: "ai";
      snapshot: RoleSnapshotResult["snapshot"];
      newElements?: RoleSnapshotResult["newElements"];
      refs?: RoleSnapshotResult["refs"];
      stats?: RoleSnapshotResult["stats"];
      labels?: boolean;
      labelsCount?: number;
      labelsSkipped?: number;
      annotations?: AnnotationItem[];
      imagePath?: string;
      imageType?: "png" | "jpeg";
    }
);

export async function browserStatus(
  baseUrl?: BrowserClientTarget,
  opts?: BrowserClientProfileOptions,
): Promise<BrowserStatus> {
  return await requestBrowserJson<BrowserStatus>(baseUrl, "/", {
    profile: opts?.profile,
    timeoutMs: browserClientTimeout(
      baseUrl,
      opts?.timeoutMs,
      resolveTimeoutMs("plugin.browser.client.status", BROWSER_STATUS_REQUEST_TIMEOUT_MS),
    ),
    signal: opts?.signal,
  });
}

export async function browserDoctor(
  baseUrl?: BrowserClientTarget,
  opts?: { profile?: string; deep?: boolean; signal?: AbortSignal },
): Promise<BrowserDoctorReport> {
  return await requestBrowserJson(baseUrl, "/doctor", {
    profile: opts?.profile,
    query: opts?.deep ? { deep: "true" } : undefined,
    timeoutMs: browserClientTimeout(
      baseUrl,
      undefined,
      opts?.deep
        ? resolveTimeoutMs(
            "plugin.browser.client.deep-doctor",
            BROWSER_DEEP_DOCTOR_REQUEST_TIMEOUT_MS,
          )
        : resolveTimeoutMs("plugin.browser.client.doctor", BROWSER_DOCTOR_REQUEST_TIMEOUT_MS),
    ),
    signal: opts?.signal,
  });
}

export async function browserProfiles(
  baseUrl?: BrowserClientTarget,
  opts?: BrowserClientTimeoutOptions,
): Promise<ProfileStatus[]> {
  const res = await requestBrowserJson<{ profiles: ProfileStatus[] }>(baseUrl, "/profiles", {
    timeoutMs: browserClientTimeout(
      baseUrl,
      opts?.timeoutMs,
      resolveTimeoutMs("plugin.browser.client.enumerate", 3000),
    ),
    signal: opts?.signal,
  });
  return res.profiles ?? [];
}

export async function browserSystemProfiles(
  baseUrl?: BrowserClientTarget,
  opts?: BrowserClientTimeoutOptions,
): Promise<SystemProfileInfo[]> {
  const res = await requestBrowserJson<{ systemProfiles: SystemProfileInfo[] }>(
    baseUrl,
    "/system-profiles",
    {
      timeoutMs: browserClientTimeout(
        baseUrl,
        opts?.timeoutMs,
        resolveTimeoutMs("plugin.browser.client.enumerate", 3000),
      ),
      signal: opts?.signal,
    },
  );
  return res.systemProfiles ?? [];
}

export async function browserImportProfile(
  baseUrl: BrowserClientTarget,
  opts: Omit<ImportSystemProfileParams, "makeDefault"> & {
    signal?: AbortSignal;
  },
): Promise<BrowserImportProfileResult> {
  return await postBrowserJson(
    baseUrl,
    "/profiles/import",
    {
      browser: opts.browser,
      systemProfile: opts.systemProfile,
      into: opts.into,
      domains: opts.domains,
    },
    resolveTimeoutMs("plugin.browser.profile-import", 120_000),
    { signal: opts.signal },
  );
}

export async function browserStart(
  baseUrl?: BrowserClientTarget,
  opts?: BrowserClientProfileOptions,
): Promise<void> {
  await sendProfilePost(baseUrl, "/start", opts);
}

export async function browserStop(
  baseUrl?: BrowserClientTarget,
  opts?: BrowserClientProfileOptions,
): Promise<void> {
  await sendProfilePost(baseUrl, "/stop", opts);
}

export type BrowserCreateProfileResult = {
  ok: true;
  profile: string;
  transport?: BrowserTransport;
  cdpPort: number | null;
  cdpUrl: string | null;
  userDataDir: string | null;
  color: string;
  isRemote: boolean;
};

export type BrowserDeleteProfileResult = {
  ok: true;
  profile: string;
  deleted: boolean;
};

function normalizeBrowserTabsResult(value: unknown): BrowserTabsResult {
  const result = asNullableRecord(value);
  if (result?.running === false) {
    return { running: false, tabs: [] };
  }
  return {
    running: true,
    tabs: Array.isArray(result?.tabs) ? result.tabs : [],
  };
}

export async function browserTabs(
  baseUrl?: BrowserClientTarget,
  opts?: BrowserClientProfileOptions,
): Promise<BrowserTabsResult> {
  const res = await requestBrowserJson<BrowserTabsResult>(baseUrl, "/tabs", {
    profile: opts?.profile,
    timeoutMs: browserClientTimeout(
      baseUrl,
      opts?.timeoutMs,
      resolveTimeoutMs("plugin.browser.client.enumerate", 3000),
    ),
    signal: opts?.signal,
  });
  return normalizeBrowserTabsResult(res);
}

export async function browserOpenTab(
  baseUrl: BrowserClientTarget,
  url: string,
  opts?: {
    profile?: string;
    label?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    managedOnly?: boolean;
    muted?: true;
    requestTimeoutMs?: number;
  },
): Promise<BrowserOpenResult> {
  const timeoutMs = resolveOptionalBrowserOpenTabTimeoutMs(opts?.timeoutMs);
  return await postBrowserJson(
    baseUrl,
    "/tabs/open",
    {
      url,
      ...(opts?.label ? { label: opts.label } : {}),
      ...(opts?.muted && { muted: true }),
      ...(opts?.managedOnly ? { managedOnly: true } : {}),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    },
    Math.max(
      clampPositiveTimerTimeoutMs(opts?.requestTimeoutMs) ?? 0,
      resolveBrowserOpenTabRequestTimeoutMs(timeoutMs),
    ),
    opts,
  );
}

export async function browserFocusTab(
  baseUrl: BrowserClientTarget,
  targetId: string,
  opts?: BrowserClientProfileOptions,
): Promise<{ ok: true; targetId?: string }> {
  return await postBrowserJson(
    baseUrl,
    "/tabs/focus",
    { targetId },
    browserClientTimeout(
      baseUrl,
      opts?.timeoutMs,
      resolveTimeoutMs("plugin.browser.client.tab-control", 5000),
    ),
    opts,
  );
}

export async function browserCloseTab(
  baseUrl: BrowserClientTarget,
  targetId: string,
  opts?: BrowserClientProfileOptions,
): Promise<{ ok: true; targetId?: string }> {
  const path = `/tabs/${encodeURIComponent(targetId)}`;
  return await requestBrowserJson(baseUrl, path, {
    profile: opts?.profile,
    method: "DELETE",
    timeoutMs: browserClientTimeout(
      baseUrl,
      opts?.timeoutMs,
      resolveTimeoutMs("plugin.browser.client.tab-control", 5000),
    ),
    signal: opts?.signal,
  });
}

export async function browserSnapshot(
  baseUrl: BrowserClientTarget,
  opts: {
    format?: "aria" | "ai";
    targetId?: string;
    limit?: number;
    maxChars?: number;
    refs?: "role" | "aria";
    interactive?: boolean;
    compact?: boolean;
    depth?: number;
    selector?: string;
    frame?: string;
    labels?: boolean;
    urls?: boolean;
    mode?: "efficient";
    profile?: string;
    timeoutMs?: number;
    timeoutSource?: BrowserRequestTimeoutSource;
    signal?: AbortSignal;
  },
): Promise<SnapshotResult> {
  const requestedMs = clampPositiveTimerTimeoutMs(opts.timeoutMs);
  const resolvedTimeoutMs = requestedMs ?? resolveBrowserSnapshotRequestDefaultMs();
  return await requestBrowserJson<SnapshotResult>(baseUrl, "/snapshot", {
    query: {
      ...(opts.format ? { format: opts.format } : {}),
      ...(opts.targetId ? { targetId: opts.targetId } : {}),
      ...(typeof opts.limit === "number" ? { limit: opts.limit } : {}),
      ...(typeof opts.maxChars === "number" && Number.isFinite(opts.maxChars)
        ? { maxChars: opts.maxChars }
        : {}),
      ...(opts.refs === "aria" || opts.refs === "role" ? { refs: opts.refs } : {}),
      ...(typeof opts.interactive === "boolean" ? { interactive: opts.interactive } : {}),
      ...(typeof opts.compact === "boolean" ? { compact: opts.compact } : {}),
      ...(typeof opts.depth === "number" && Number.isFinite(opts.depth)
        ? { depth: opts.depth }
        : {}),
      ...(opts.selector?.trim() ? { selector: opts.selector.trim() } : {}),
      ...(opts.frame?.trim() ? { frame: opts.frame.trim() } : {}),
      ...(opts.labels === true ? { labels: "1" } : {}),
      ...(opts.urls === true ? { urls: "1" } : {}),
      ...(opts.mode ? { mode: opts.mode } : {}),
      timeoutMs: resolvedTimeoutMs,
      ...((requestedMs === undefined || opts.timeoutSource === "inferred") && {
        timeoutSource: "inferred",
      }),
    },
    profile: opts.profile,
    timeoutMs: resolvedTimeoutMs,
    timeoutSource: opts.timeoutSource,
    signal: opts.signal,
  });
}
