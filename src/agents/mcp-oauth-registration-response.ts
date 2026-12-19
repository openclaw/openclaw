import type { FetchLike } from "@modelcontextprotocol/client";
import { cancelUnreadResponseBody, readResponseWithLimit } from "../infra/http-response-body.js";

function isRegistrationPost(input: RequestInfo | URL, init?: RequestInit): boolean {
  const method = init?.method ?? (input instanceof Request ? input.method : "GET");
  return method.toUpperCase() === "POST";
}

/** Omit null optional RFC 7591 software metadata before SDK validation. */
export function withMcpRegistrationResponseCompatibility(fetchFn: FetchLike): FetchLike {
  return async (input, init) => {
    const response = await fetchFn(input, init);
    if (response.status !== 201 || !response.body || !isRegistrationPost(input, init)) {
      return response;
    }

    let registration;
    try {
      const bytes = await readResponseWithLimit(response.clone(), 262_144);
      registration = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      return response;
    }
    if (
      typeof registration?.client_id !== "string" ||
      (registration.software_id !== null && registration.software_version !== null)
    ) {
      return response;
    }
    for (const field of ["software_id", "software_version"]) {
      if (registration[field] === null) {
        delete registration[field];
      }
    }
    await cancelUnreadResponseBody(response);
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    headers.delete("content-encoding");
    return new Response(JSON.stringify(registration), {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  };
}
