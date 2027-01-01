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
  MSTEAMS_REQUEST_TIMEOUT_MS,
  resolveMSTeamsRequestTimeoutMs,
  pickMSTeamsTimeoutSettings,
  type MSTeamsTimeoutSettings,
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

export type MSTeamsGraphToken = MSTeamsTimeoutSettings & { accessToken: string; origin: string };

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
}) {
  const assertReadAuthority = captureChannelReadAuthority();
  const assertRequestCurrent = captureGraphRequestCurrentness(assertReadAuthority);
  assertRequestCurrent?.();
  const hasBody = params.body !== undefined;
  const url =
    params.absoluteUrl ?? `${params.token.origin}/${params.beta ? "beta" : "v1.0"}${params.path}`;
  const timeoutMs = resolveMSTeamsRequestTimeoutMs(
    params.deadline,
    params.token.timeouts ? params.token : undefined,
  );
  const chunkTimeoutMs = params.deadline
    ? params.deadline.chunkTimeoutMs
    : timeoutMs !== MSTEAMS_REQUEST_TIMEOUT_MS
      ? timeoutMs
      : undefined;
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
    timeoutMs,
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
    return { response: responseWithRelease(response, release), chunkTimeoutMs };
  } finally {
    if (releaseInFinally) {
      await release();
    }
  }
}

async function readOptionalGraphJson<T>(
  { response: res, chunkTimeoutMs }: Awaited<ReturnType<typeof requestGraph>>,
  label: string,
): Promise<T> {
  if (res.status === 204 || res.headers.get("content-length") === "0") {
    return undefined as T;
  }
  return await readProviderJsonResponse<T>(res, label, { chunkTimeoutMs });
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
    return await readProviderJsonResponse<T>(response.response, `Graph ${params.url} failed`, {
      chunkTimeoutMs: response.chunkTimeoutMs,
    });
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
  deadline?: MSTeamsRequestDeadline;
  maxPages?: number;
  findOne?: (item: T) => boolean;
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
      ...(openClawCfg.timeouts ? { cfg: pickMSTeamsTimeoutSettings(openClawCfg) } : {}),
      tenantId: creds.tenantId,
      clientId: creds.appId,
      clientSecret: creds.appPassword,
      accountId,
    });
    assertRequestCurrent?.();
    if (delegated) {
      return {
        accessToken: delegated,
        origin: PUBLIC_GRAPH_ORIGIN,
        ...pickMSTeamsTimeoutSettings(openClawCfg),
      };
    }
  }

  const { app } = await loadMSTeamsSdkWithAuth(creds, {
    ...resolveMSTeamsSdkCloudOptions(msteamsCfg),
    ...pickMSTeamsTimeoutSettings(openClawCfg),
  });
  assertRequestCurrent?.();
  const tokenProvider = createMSTeamsTokenProvider(app);
  const accessToken = await withMSTeamsRequestDeadline({
    cfg: openClawCfg,
    label: "MS Teams Graph token",
    work: () => tokenProvider.getAccessToken("https://graph.microsoft.com"),
  });
  assertRequestCurrent?.();
  if (!accessToken) {
    throw new Error("MS Teams graph token unavailable");
  }
  return {
    accessToken,
    origin: resolveGraphOrigin(tokenProvider),
    ...pickMSTeamsTimeoutSettings(openClawCfg),
  };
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
  await response.response.body?.cancel().catch(() => undefined);
}

export async function listChannelsForTeamWithPageInfo(
  token: MSTeamsGraphToken,
  teamId: string,
): Promise<PaginatedResult<GraphChannel>> {
  const path = `/teams/${encodeURIComponent(teamId)}/channels?$select=id,displayName`;
  return await fetchAllGraphPages<GraphChannel>({ token, path });
}
