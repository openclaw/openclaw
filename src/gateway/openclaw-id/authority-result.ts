import type { AuthorityEvent } from "../../../packages/openclaw-id-protocol/src/index.js";

export type AuthorityRefusal = {
  ok: false;
  code: string;
  detail: string;
};

export type AuthorityAccepted = {
  ok: true;
  status: "applied" | "pending";
  events: AuthorityEvent[];
};
