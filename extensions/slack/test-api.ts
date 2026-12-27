import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";

export {
  createSlackWebClient,
  createSlackWriteClient,
  resolveSlackWebClientOptions,
} from "./src/client.js";

export type SlackDmReplyTestApi = typeof import("./dm-reply.test-api.js");

type SlackActions = typeof import("./src/actions.js");

const loadSlackActions = createLazyRuntimeModule(() => import("./src/actions.js"));

export const preloadSlackActions = async (): Promise<void> => {
  await loadSlackActions();
};

export const listSlackReactions: SlackActions["listSlackReactions"] = async (...args) =>
  (await loadSlackActions()).listSlackReactions(...args);
export const sendSlackMessage: SlackActions["sendSlackMessage"] = async (...args) =>
  (await loadSlackActions()).sendSlackMessage(...args);
