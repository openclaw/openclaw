export { getOrCreateAccountThrottler, releaseAccountThrottler } from "./src/account-throttler.js";
export { apiThrottler } from "./src/bot.runtime.js";
// Host integration tests exercise Telegram ingress through the existing test-only API.
export const loadTelegramHandlerAuthorizationForTest = () =>
  import("./src/bot-handlers.inbound-authorization.js");
export type { ReplyResolverOptions } from "./src/bot-message-dispatch.telegram-http.test-support.js";
export const loadTelegramDispatchHttpFixture = () =>
  import("./src/bot-message-dispatch.telegram-http.test-support.js");
export const loadTelegramNativePipelineFixture = () =>
  import("./src/bot.create-telegram-bot.native-pipeline.test-support.js");
export { renderTelegramProgressDraftPreview } from "./src/progress-draft-preview.js";
export { telegramHtmlToPlainTextFallback } from "./src/format.js";
export { resolveTelegramMessageCacheScope } from "./src/message-cache-persistence.js";
export { createTelegramMessageCache } from "./src/message-cache.js";
export {
  clearTelegramRuntimeForTest,
  resetTelegramMessageCacheForTest,
} from "./src/runtime.test-support.js";
