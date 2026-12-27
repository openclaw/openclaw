import type { RequestListener, ServerResponse } from "node:http";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { withTimeout } from "openclaw/plugin-sdk/time-runtime";
import { MSTEAMS_REQUEST_TIMEOUT_MS, type MSTeamsTimeoutSettings } from "./request-timeout.js";

export function createMSTeamsWebhookHandler(
  expressApp: RequestListener,
  warn: (message: string) => void,
  cfg?: MSTeamsTimeoutSettings,
) {
  const responses = new Map<ServerResponse, Promise<void>>();
  let closing = false;
  return {
    handler: ((req, res) => {
      if (closing) {
        res.writeHead(503, { "Retry-After": "1" });
        res.end("Service Unavailable");
        return Promise.resolve();
      }
      const response = createDeferred<void>();
      responses.set(res, response.promise);
      const done = () => {
        res.off("finish", done);
        res.off("close", done);
        responses.delete(res);
        response.resolve();
      };
      res.once("finish", done);
      res.once("close", done);
      try {
        expressApp(req, res);
      } catch (error) {
        done();
        throw error;
      }
      return response.promise;
    }) satisfies RequestListener,
    close: async () => {
      closing = true;
      if (responses.size === 0) {
        return;
      }
      const timeoutMs = resolveTimeoutMs(
        "plugin.msteams.webhook-drain",
        MSTEAMS_REQUEST_TIMEOUT_MS,
        cfg,
      );
      try {
        await withTimeout(
          Promise.all(responses.values()),
          timeoutMs,
          "Microsoft Teams webhook shutdown",
        );
      } catch {
        warn(
          `Microsoft Teams webhook shutdown exceeded ${timeoutMs / 1000} seconds; closing active responses`,
        );
        for (const response of responses.keys()) {
          response.destroy();
        }
      }
    },
  };
}
