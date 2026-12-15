export const GOOGLE_PLAN_QA_CLIENT = "qa-google-plan-client";
export const GOOGLE_PLAN_QA_PROMPT = "Reply with the fixture greeting. [qa-google-plan-turn]";
export const GOOGLE_PLAN_QA_REPLY = "GOOGLE-PLAN-OAUTH-MOCK-OK";
export const GOOGLE_PLAN_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_PLAN_INTERACTIONS_URL =
  "https://generativelanguage.googleapis.com/v1beta/interactions:createPerUserQuota";

export function createGooglePlanFixtureFetch({ origin, refreshToken, record, fetchImpl }) {
  const fixture = new URL(origin);
  if (
    fixture.protocol !== "http:" ||
    fixture.hostname !== "127.0.0.1" ||
    fixture.origin !== origin ||
    !fixture.port ||
    !/^mock-refresh-[A-Za-z0-9_-]+$/u.test(refreshToken)
  ) {
    throw new Error("Google plan QA requires a numeric loopback origin and a mock grant");
  }
  let refreshedAccess;
  return Object.assign(
    async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const reject = async () => {
        await record("unexpected");
        throw new Error("Google plan QA blocked a non-fixture network request");
      };
      if (request.method !== "POST" || request.headers.has("x-goog-api-key")) {
        return reject();
      }
      if (request.url === GOOGLE_PLAN_TOKEN_URL) {
        const form = new URLSearchParams(await request.text());
        const proof = request.headers.get("dpop");
        if (
          form.get("grant_type") !== "refresh_token" ||
          form.get("refresh_token") !== refreshToken ||
          request.headers.has("authorization") ||
          !proof
        ) {
          return reject();
        }
        const response = await fetchImpl(new URL(url.pathname, fixture), {
          method: "POST",
          signal: request.signal,
          redirect: "error",
          headers: { dpop: proof },
          body: new URLSearchParams({
            grant_type: "refresh_token",
            refresh_token: refreshToken,
            client_id: GOOGLE_PLAN_QA_CLIENT,
          }),
        });
        if (response.ok) {
          const data = await response.clone().json();
          if (
            typeof data.access_token !== "string" ||
            !/^mock-access-[A-Za-z0-9_-]+$/u.test(data.access_token)
          ) {
            throw new Error("Google plan QA mock returned a non-fixture access token");
          }
          refreshedAccess = data.access_token;
          record("refresh-ok");
        } else if (response.status === 400 && response.headers.has("dpop-nonce")) {
          record("nonce-challenge");
        }
        return response;
      }
      if (
        request.url !== GOOGLE_PLAN_INTERACTIONS_URL ||
        !refreshedAccess ||
        request.headers.get("authorization") !== "Bearer " + refreshedAccess ||
        request.headers.has("x-goog-user-project") ||
        request.headers.has("dpop")
      ) {
        return reject();
      }
      const body = await request.text();
      const payload = JSON.parse(body);
      if (!JSON.stringify(payload.input)?.includes(GOOGLE_PLAN_QA_PROMPT)) {
        return reject();
      }
      const response = await fetchImpl(new URL(url.pathname, fixture), {
        method: "POST",
        signal: request.signal,
        redirect: "error",
        headers: { authorization: "Bearer " + refreshedAccess, "content-type": "application/json" },
        body,
      });
      if (response.ok) {
        record("plan-turn-ok");
      }
      return response;
    },
    { mock: {} },
  );
}

const {
  OPENCLAW_QA_GOOGLE_PLAN_FIXTURE_ORIGIN: origin,
  OPENCLAW_QA_GOOGLE_PLAN_FIXTURE_REFRESH: refreshToken,
} = process.env;
if (origin || refreshToken) {
  if (!origin || !refreshToken) {
    throw new Error("Google plan QA preload is missing its fixture handoff");
  }
  const fetchImpl = globalThis.fetch;
  globalThis.fetch = createGooglePlanFixtureFetch({
    origin,
    refreshToken,
    record: async (event) => {
      if (event === "unexpected") {
        // Forward only the rejection category; never send the rejected request.
        await fetchImpl(new URL("/__qa_unexpected", origin), {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(2000),
        });
      }
    },
    fetchImpl,
  });
}
