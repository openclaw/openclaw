import type { InternalSessionEntry as SessionEntry } from "./types.js";

type SessionAdmissionEntryIdentity = Readonly<
  Pick<SessionEntry, "sessionId" | "lifecycleRevision">
>;

export type SessionAdmissionTransition = Readonly<{
  previous?: SessionAdmissionEntryIdentity;
  current: SessionAdmissionEntryIdentity;
}>;
