import { createSubsystemLogger } from "openclaw/plugin-sdk/logging-core";
import type { Browser, CDPSession } from "playwright-core";
import { isRetiredFetchInterceptionError } from "./cdp-fetch-interception.js";
export type PausedRequest = {
  requestId: string;
  networkId?: string;
  frameId?: string;
  resourceType: string;
  request: { url: string; headers: Record<string, string> };
};
export type BackstopTab = {
  owns: (frameId: string) => boolean;
  intercept: (event: PausedRequest) => void;
  attach: (session: CDPSession) => void;
};
type Backstop = {
  tabs: Set<BackstopTab>;
  handled: Set<string>;
  session?: CDPSession;
  stopped: boolean;
};
const backstops = new WeakMap<Browser, Backstop>();
export const MAX_HANDLED_KEYS = 256;
const BACKSTOP_START_TIMEOUT_MS = 2_000;
const log = createSubsystemLogger("browser").child("navigation");
let backstopIssueLogged = false;

export const handledKey = (event: PausedRequest) => `${event.frameId ?? ""} ${event.request.url}`;

function reportBackstopIssue(error: unknown) {
  if (backstopIssueLogged) {
    return;
  }
  backstopIssueLogged = true;
  if (String(error).includes("wasn't found")) {
    log.debug("Browser-level document interception is unavailable; tab interception applies.");
  } else {
    log.warn(
      `Browser-level document interception failed; tab interception applies: ${String(error)}`,
    );
  }
}

function stopBackstop(backstop: Backstop, error: unknown) {
  if (backstop.stopped) {
    return;
  }
  backstop.stopped = true;
  void backstop.session?.detach().catch(() => {});
  reportBackstopIssue(error);
}

async function startBackstop(browser: Browser, backstop: Backstop) {
  const timer = setTimeout(() => {
    stopBackstop(backstop, new Error("Browser-level document interception did not start in time"));
  }, BACKSTOP_START_TIMEOUT_MS);
  try {
    let session: CDPSession;
    try {
      session = await browser.newBrowserCDPSession();
    } catch (error) {
      if (!backstop.stopped) {
        backstops.delete(browser);
      }
      stopBackstop(backstop, error);
      return;
    }
    if (backstop.stopped) {
      void session.detach().catch(() => {});
      return;
    }
    backstop.session = session;
    session.on("Fetch.requestPaused", (event: PausedRequest) => {
      try {
        const frameId = event.frameId;
        const tab =
          !backstop.handled.delete(handledKey(event)) && frameId
            ? [...backstop.tabs].find((candidate) => candidate.owns(frameId))
            : undefined;
        if (tab) {
          tab.intercept(event);
          return;
        }
      } catch (error) {
        reportBackstopIssue(error);
      }
      void session
        .send("Fetch.continueRequest", { requestId: event.requestId })
        .catch((error: unknown) => {
          if (!isRetiredFetchInterceptionError(error)) {
            reportBackstopIssue(error);
          }
        });
    });
    for (const tab of backstop.tabs) {
      tab.attach(session);
    }
    await session.send("Fetch.enable", {
      patterns: [{ urlPattern: "*", resourceType: "Document", requestStage: "Request" }],
    });
  } catch (error) {
    stopBackstop(backstop, error);
  } finally {
    clearTimeout(timer);
  }
}

export function joinBackstop(browser: Browser, tab: BackstopTab) {
  let backstop = backstops.get(browser);
  if (!backstop) {
    backstop = { tabs: new Set(), handled: new Set(), stopped: false };
    backstops.set(browser, backstop);
    void startBackstop(browser, backstop);
  }
  const joined = backstop;
  joined.tabs.add(tab);
  if (joined.session && !joined.stopped) {
    tab.attach(joined.session);
  }
  return {
    handled: joined.handled,
    leave: () => {
      joined.tabs.delete(tab);
      if (joined.tabs.size === 0 && !joined.stopped) {
        joined.stopped = true;
        backstops.delete(browser);
        void joined.session?.detach().catch(() => {});
      }
    },
  };
}
