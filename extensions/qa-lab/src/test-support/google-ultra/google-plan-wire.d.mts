export const GOOGLE_PLAN_QA_CLIENT: string;
export const GOOGLE_PLAN_QA_PROMPT: string;
export const GOOGLE_PLAN_QA_REPLY: string;
export const GOOGLE_PLAN_TOKEN_URL: string;
export const GOOGLE_PLAN_INTERACTIONS_URL: string;

export function createGooglePlanFixtureFetch(options: {
  origin: string;
  refreshToken: string;
  record: (event: string) => void | Promise<void>;
  fetchImpl: typeof fetch;
}): typeof fetch & { mock: object };
