import type { RouteLocation } from "@openclaw/uirouter";
import type { SessionCatalogProfileRelation } from "../../../../packages/gateway-protocol/src/index.js";
import type { BoardFace } from "../../lib/board/settings.ts";
import type { MissingSessionRouteData } from "./route-loader-session-reference.ts";
import type { ChatSessionSnapshot } from "./session-message-cache.ts";

export type SessionRouteCandidate = ({ agentId: string } | { catalogLabel: string }) & {
  displayName: string;
  href: string;
  idPrefix: string;
};

export type ChatRouteData =
  | {
      kind: "session";
      sessionKey: string;
      catalogProfileRelation?: SessionCatalogProfileRelation;
      creation?: Readonly<{ admitted: boolean }>;
      agentId?: string;
      draft?: string;
      focusComposer?: boolean;
      messageId?: string;
      dashboardExpanded?: boolean;
      face: BoardFace;
      shortId?: string;
      routeLoadingSkeleton?: true;
      sessionResolutionFromCache?: "roster" | "snapshot";
      canonicalLocation?: RouteLocation;
      canonicalLocationReady?: Promise<RouteLocation | null>;
      canonicalLocationSource?: RouteLocation;
    }
  | {
      kind: "ambiguous";
      shortId: string;
      candidates: SessionRouteCandidate[];
      truncated: boolean;
      face: BoardFace;
    }
  | {
      kind: "preview";
      sessionKey: string;
      cacheKey: string;
      snapshot: ChatSessionSnapshot;
      face: BoardFace;
    }
  | { kind: "unavailable-home"; agentId: string; face: BoardFace }
  | MissingSessionRouteData
  | { kind: "route-error"; message: string; face: "chat" };

export type SessionChatRouteData = Omit<
  Extract<ChatRouteData, { kind: "session" }>,
  "face" | "kind"
> & {
  face?: BoardFace;
  kind?: "session";
};
