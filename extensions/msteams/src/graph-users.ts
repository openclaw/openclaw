import {
  escapeOData,
  fetchAllGraphPages,
  fetchGraphJson,
  type GraphResponse,
  type GraphUser,
  type MSTeamsGraphToken,
  type PaginatedResult,
} from "./graph.js";

export async function searchGraphUsers(params: {
  token: MSTeamsGraphToken;
  query: string;
  top?: number;
}): Promise<GraphUser[]> {
  const query = params.query.trim();
  if (!query) {
    return [];
  }

  if (query.includes("@")) {
    const escaped = escapeOData(query);
    const filter = `(mail eq '${escaped}' or userPrincipalName eq '${escaped}')`;
    const path = `/users?$filter=${encodeURIComponent(filter)}&$select=id,displayName,mail,userPrincipalName`;
    const res = await fetchGraphJson<GraphResponse<GraphUser>>({ token: params.token, path });
    return res.value ?? [];
  }

  const top = params.top !== undefined && params.top > 0 ? params.top : 10;
  const path = `/users?$search=${encodeURIComponent(`"displayName:${query}"`)}&$select=id,displayName,mail,userPrincipalName&$top=${top}`;
  const res = await fetchGraphJson<GraphResponse<GraphUser>>({
    token: params.token,
    path,
    headers: { ConsistencyLevel: "eventual" },
  });
  return res.value ?? [];
}

export async function findGraphUsersByExactIdentity(params: {
  token: MSTeamsGraphToken;
  query: string;
}): Promise<PaginatedResult<GraphUser>> {
  const query = params.query.trim();
  if (!query) {
    return { items: [], truncated: false };
  }
  const escaped = escapeOData(query);
  const filter =
    `(displayName eq '${escaped}' or mail eq '${escaped}' or ` +
    `userPrincipalName eq '${escaped}')`;
  const path =
    `/users?$filter=${encodeURIComponent(filter)}` +
    "&$select=id,displayName,mail,userPrincipalName";
  return await fetchAllGraphPages<GraphUser>({ token: params.token, path });
}
