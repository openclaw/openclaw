import type { EventEmitter } from "node:events";
import { createSubsystemLogger } from "openclaw/plugin-sdk/logging-core";
import {
  assertBrowserNavigationAllowed,
  type BrowserNavigationPolicyOptions,
} from "./navigation-guard.js";

const log = createSubsystemLogger("browser").child("navigation");

type FrameTree = { frame: { id: string; url: string }; childFrames?: FrameTree[] };
type StandingDocument = {
  url: string;
  headers: Record<string, string>;
  frameId?: string;
  mainFrameId?: string;
};

function networkOrigin(url: string): string | undefined {
  const origin = URL.parse(url)?.origin;
  return origin && origin !== "null" ? origin : undefined;
}

export function createStandingNavigationPolicy() {
  let policy: BrowserNavigationPolicyOptions | undefined;
  let denialLogged = false;
  const frames = new Set<string>();
  const frameOrigins = new Map<string, string>();
  const pageRequested = new Map<string, string>();
  const frameCommitted = (frameId: string, url: string) => {
    frames.add(frameId);
    const origin = networkOrigin(url);
    if (origin) {
      frameOrigins.set(frameId, origin);
    } else {
      frameOrigins.delete(frameId);
    }
  };
  const seed = (tree: FrameTree) => {
    frameCommitted(tree.frame.id, tree.frame.url);
    for (const child of tree.childFrames ?? []) {
      seed(child);
    }
  };
  return {
    set({ standingSsrfPolicy, browserProxyMode }: BrowserNavigationPolicyOptions) {
      if (standingSsrfPolicy) {
        policy = {
          ssrfPolicy: standingSsrfPolicy,
          ...(browserProxyMode ? { browserProxyMode } : {}),
        };
      }
    },
    frameCommitted,
    seed,
    hasFrame: (frameId: string) => frames.has(frameId),
    observe(events: EventEmitter) {
      const attached = (event: { frameId: string }) => {
        frames.add(event.frameId);
      };
      const committed = (event: { frame: { id: string; url: string } }) => {
        frameCommitted(event.frame.id, event.frame.url);
      };
      const requested = (event: { frameId: string; url: string }) => {
        pageRequested.set(event.frameId, event.url.split("#", 1)[0] ?? event.url);
      };
      const removed = (event: { frameId: string; reason?: string }) => {
        if (event.reason !== "swap") {
          frames.delete(event.frameId);
          frameOrigins.delete(event.frameId);
          pageRequested.delete(event.frameId);
        }
      };
      events.on("Page.frameAttached", attached);
      events.on("Page.frameNavigated", committed);
      events.on("Page.frameRequestedNavigation", requested);
      events.on("Page.frameDetached", removed);
      return () => {
        events.off("Page.frameAttached", attached);
        events.off("Page.frameNavigated", committed);
        events.off("Page.frameRequestedNavigation", requested);
        events.off("Page.frameDetached", removed);
      };
    },
    async denial(document: StandingDocument): Promise<"Aborted" | "BlockedByClient" | undefined> {
      const { frameId, mainFrameId } = document;
      const pageInitiated = frameId !== undefined && pageRequested.get(frameId) === document.url;
      if (pageInitiated) {
        pageRequested.delete(frameId);
      }
      if (!policy) {
        return undefined;
      }
      const origin = networkOrigin(document.url);
      if (
        origin &&
        ((frameId && frameOrigins.get(frameId) === origin) ||
          (mainFrameId && frameOrigins.get(mainFrameId) === origin))
      ) {
        return undefined;
      }
      try {
        await assertBrowserNavigationAllowed({ url: document.url, ...policy });
        return undefined;
      } catch (error) {
        if (!denialLogged) {
          denialLogged = true;
          log.warn(
            `Stopped a document the page requested between browser actions (${error instanceof Error ? error.name : "error"}).`,
          );
        }
      }
      const hasReferrer = Object.keys(document.headers).some(
        (name) => name.toLowerCase() === "referer",
      );
      return frameId === mainFrameId && !pageInitiated && !hasReferrer
        ? "BlockedByClient"
        : "Aborted";
    },
  };
}
