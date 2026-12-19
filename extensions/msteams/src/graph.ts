import { AsyncLocalStorage } from "node:async_hooks";
import {
  captureChannelReadAuthority,
  responseWithRelease,
} from "openclaw/plugin-sdk/fetch-runtime";
import {
  createProviderHttpError,
  readProviderJsonResponse,
} from "openclaw/plugin-sdk/provider-http";
import { fetchWithSsrFGuard, type OpenClawConfig } from "../runtime-api.js";
import { resolveMSTeamsRuntimeAccount } from "./accounts.js";
import { PUBLIC_GRAPH_ORIGIN, resolveGraphOrigin } from "./attachments/shared.js";
import { resolveMSTeamsSdkCloudOptions } from "./cloud.js";
import {
  resolveMSTeamsRequestTimeoutMs,
  type MSTeamsRequestDeadline,
  withMSTeamsRequestDeadline,
} from "./request-timeout.js";
import { createMSTeamsTokenProvider, loadMSTeamsSdkWithAuth } from "./sdk.js";
import { resolveDelegatedAccessToken } from "./token.js";
import { buildUserAgent } from "./user-agent.js";

const graphRequestCurrentness = new AsyncLocalStorage<(() => void) | undefined>();

export function runWithMSTeamsGraphRequestCurrentness<T>(
  assertCurrent: (() => void) | undefined,
  work: () => T,
): T {
  assertCurrent?.();
  return graphRequestCurrentness.run(assertCurrent, work);
}

function captureGraphRequestCurrentness(assertReadAuthority: (() => void) | undefined) {
  const assertCurrent = graphRequestCurrentness.getStore();
  if (!assertCurrent) {
    return assertReadAuthority;
  }
  // Carry the caller through Graph preparation without fencing accepted mutation results.
  return () => {
    assertReadAuthority?.();
    assertCurrent();
  };
}

export type GraphUser = {
  id?: string;
  displayName?: string;
  userPrincipalName?: string;
  mail?: string;
};

export type GraphGroup = Pick<GraphUser, "id" | "displayName">;

export type GraphChannel = Pick<GraphUser, "id" | "displayName">;

export type GraphResponse<T> = { value?: T[]; "@odata.nextLink"?: string };

export type MSTeamsGraphToken = { accessToken: string; origin: string };

export function escapeOData(value: string): string {
  return value.replace(/'/g, "''");
}

async function requestGraph(params: {
  token: MSTeamsGraphToken;
  path: string;
  method?: "GET" | "POST" | "PATCH" | "DELETE";
  beta?: boolean;
  absoluteUrl?: string;
  headers?: Record<string, string>;
  body?: unknown;
  errorPrefix?: string;
  deadline?: MSTeamsRequestDeadline;
}): Promise<Response> {
  const assertReadAuthority = captureChannelReadAuthority();
  const assertRequestCurrent = captureGraphRequestCurrentness(assertReadAuthority);
  assertRequestCurrent?.();
  const hasBody = params.body !== undefined;
  const url =
    params.absoluteUrl ?? `${params.token.origin}/${params.beta ? "beta" : "v1.0"}${params.path}`;
  const { response, release } = await fetchWithSsrFGuard({
    url,
    init: {
      method: params.method,
      headers: {
        "User-Agent": buildUserAgent(),
        Authorization: `Bearer ${params.token.accessToken}`,
        ...(hasBody ? { "Content-Type": "application/json" } : {}),
        ...params.headers,
      },
      body: hasBody ? JSON.stringify(params.body) : undefined,
    },
    auditContext: params.absoluteUrl ? "msteams.graph.absolute" : "msteams.graph",
    timeoutMs: resolveMSTeamsRequestTimeoutMs(params.deadline),
    beforeRequest: assertRequestCurrent,
  });
  let releaseInFinally = true;
  try {
    assertReadAuthority?.();
    if (!response.ok) {
      throw await createProviderHttpError(
        response,
        `${params.errorPrefix ?? "Graph"} ${params.path} failed`,
      );
    }
    releaseInFinally = false;
    return responseWithRelease(response, release);
  } finally {
    if (releaseInFinally) {
      await release();
    }
  }
}

async function readOptionalGraphJson<T>(res: Response, label: string): Promise<T> {
  if (res.status === 204 || res.headers.get("content-length") === "0") {
    return undefined as T;
  }
  return await readProviderJsonResponse<T>(res, label);
}

export async function mutateGraphJson<T>(params: {
  token: MSTeamsGraphToken;
  path: string;
  method: "POST" | "PATCH";
  body?: unknown;
  beta?: boolean;
}): Promise<T> {
  const errorPrefix = `Graph${params.beta ? " beta" : ""} ${params.method}`;
  const response = await requestGraph({
    token: params.token,
    path: params.path,
    method: params.method,
    body: params.body,
    beta: params.beta,
    errorPrefix,
  });
  return readOptionalGraphJson<T>(response, `${errorPrefix} ${params.path} failed`);
}

export async function fetchGraphJson<T>(params: {
  token: MSTeamsGraphToken;
  path: string;
  headers?: Record<string, string>;
  /** Optional shared operation deadline; actively aborts the guarded fetch when spent. */
  deadline?: MSTeamsRequestDeadline;
}): Promise<T> {
  const assertReadAuthority = captureChannelReadAuthority();
  try {
    const res = await requestGraph({
      token: params.token,
      path: params.path,
      headers: params.headers,
      deadline: params.deadline,
    });
    return await readOptionalGraphJson<T>(res, `Graph ${params.path} failed`);
  } finally {
    assertReadAuthority?.();
  }
}

/**
 * Fetch JSON from an absolute Graph API URL (for example @odata.nextLink
 * pagination URLs) using the token’s Graph origin.
 */
export async function fetchGraphAbsoluteUrl<T>(params: {
  token: MSTeamsGraphToken;
  url: string;
}): Promise<T> {
  const assertReadAuthority = captureChannelReadAuthority();
  try {
    const response = await requestGraph({
      token: params.token,
      path: params.url,
      absoluteUrl: params.url,
    });
    return await readProviderJsonResponse<T>(response, `Graph ${params.url} failed`);
  } finally {
    assertReadAuthority?.();
  }
}

export type PaginatedResult<T> = {
  items: T[];
  truncated: boolean;
  found?: T;
};

export async function fetchAllGraphPages<T>(params: {
  token: MSTeamsGraphToken;
  path: string;
  headers?: Record<string, string>;
  /** Optional shared operation deadline; actively aborts each guarded fetch when spent. */
  deadline?: MSTeamsRequestDeadline;
  /** Max pages to fetch before stopping. Default: 50. */
  maxPages?: number;
  /** Stop pagination early when this predicate returns true. */
  findOne?: (item: T) => boolean;
  /** Find-only callers can skip retaining every traversed page. */
  collectItems?: boolean;
}): Promise<PaginatedResult<T>> {
  const maxPages = params.maxPages ?? 50;
  const items: T[] = [];
  let nextPath: string | undefined = params.path;

  for (let page = 0; page < maxPages && nextPath; page++) {
    const res: GraphResponse<T> = await fetchGraphJson<GraphResponse<T>>({
      token: params.token,
      path: nextPath,
      headers: params.headers,
      ...(params.deadline ? { deadline: params.deadline } : {}),
    });

    const pageItems = res.value ?? [];

    const match = params.findOne ? pageItems.find(params.findOne) : undefined;
    if (params.collectItems !== false) {
      items.push(...pageItems);
    }
    if (match) {
      return { items, truncated: false, found: match };
    }

    // @odata.nextLink is an absolute URL; strip the Graph root to get a relative path
    const rawNext: string | undefined = res["@odata.nextLink"];
    if (rawNext) {
      nextPath = rawNext
        .replace(`${params.token.origin}/v1.0`, "")
        .replace(`${params.token.origin}/beta`, "");
    } else {
      nextPath = undefined;
    }
  }

  return { items, truncated: Boolean(nextPath) };
}

export async function resolveGraphToken(
  cfg: unknown,
  options?: { accountId?: string | null; preferDelegated?: boolean },
): Promise<MSTeamsGraphToken> {
  const assertRequestCurrent = captureGraphRequestCurrentness(captureChannelReadAuthority());
  assertRequestCurrent?.();
  const openClawCfg = cfg as OpenClawConfig;
  const {
    accountId,
    config: msteamsCfg,
    credentials: creds,
  } = resolveMSTeamsRuntimeAccount({
    cfg: openClawCfg,
    accountId: options?.accountId,
  });
  if (openClawCfg.channels?.msteams?.enabled === false || msteamsCfg.enabled === false) {
    throw new Error("MS Teams account disabled: " + accountId);
  }
  if (!creds) {
    throw new Error("MS Teams credentials missing");
  }
  if (msteamsCfg?.cloud === "China") {
    throw new Error(
      "Microsoft Teams Graph operations are not supported for channels.msteams.cloud=China until Graph requests are routed through the Azure China Graph endpoint.",
    );
  }

  if (options?.preferDelegated && msteamsCfg?.delegatedAuth?.enabled && creds.type === "secret") {
    const delegated = await resolveDelegatedAccessToken({
      tenantId: creds.tenantId,
      clientId: creds.appId,
      clientSecret: creds.appPassword,
      accountId,
    });
    assertRequestCurrent?.();
    if (delegated) {
      return { accessToken: delegated, origin: PUBLIC_GRAPH_ORIGIN };
    }
  }

  const { app } = await loadMSTeamsSdkWithAuth(creds, resolveMSTeamsSdkCloudOptions(msteamsCfg));
  assertRequestCurrent?.();
  const tokenProvider = createMSTeamsTokenProvider(app);
  const accessToken = await withMSTeamsRequestDeadline({
    label: "MS Teams Graph token",
    work: () => tokenProvider.getAccessToken("https://graph.microsoft.com"),
  });
  assertRequestCurrent?.();
  if (!accessToken) {
    throw new Error("MS Teams graph token unavailable");
  }
  return { accessToken, origin: resolveGraphOrigin(tokenProvider) };
}

export async function listTeamsByNameWithPageInfo(
  token: MSTeamsGraphToken,
  query: string,
): Promise<PaginatedResult<GraphGroup>> {
  const escaped = escapeOData(query);
  const filter = `resourceProvisioningOptions/Any(x:x eq 'Team') and startsWith(displayName,'${escaped}')`;
  const path = `/groups?$filter=${encodeURIComponent(filter)}&$select=id,displayName`;
  return await fetchAllGraphPages<GraphGroup>({ token, path });
}

export async function deleteGraphRequest(params: {
  token: MSTeamsGraphToken;
  path: string;
}): Promise<void> {
  const response = await requestGraph({
    token: params.token,
    path: params.path,
    method: "DELETE",
    errorPrefix: "Graph DELETE",
  });
  await response.body?.cancel().catch(() => undefined);
}

export async function listChannelsForTeamWithPageInfo(
  token: MSTeamsGraphToken,
  teamId: string,
): Promise<PaginatedResult<GraphChannel>> {
  const path = `/teams/${encodeURIComponent(teamId)}/channels?$select=id,displayName`;
  return await fetchAllGraphPages<GraphChannel>({ token, path });
}
