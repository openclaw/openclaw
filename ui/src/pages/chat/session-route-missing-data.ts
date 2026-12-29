import type { BoardFace } from "../../lib/board/settings.ts";

export type MissingSessionRouteData = {
  kind: "missing-session";
  face: BoardFace;
  currentSessionHref: string;
  sessionsHref: string;
};
