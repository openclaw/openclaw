// Loaded explicitly only by the disposable mock Gateway child.
import { createGooglePlanFixtureFetch } from "./google-plan-wire.mjs";

const {
  OPENCLAW_QA_GOOGLE_PLAN_FIXTURE_ORIGIN: origin,
  OPENCLAW_QA_GOOGLE_PLAN_FIXTURE_REFRESH: refreshToken,
} = process.env;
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
