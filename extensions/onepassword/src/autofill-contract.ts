/** 1Password's opaque-reference API; only the adapter may enter a browser. */
export type ExtResult<T> =
  | { success: true; result: T }
  | { success: false; error: { code: string } };

type LoginEntryInput = {
  type: "login";
  parameters: { website: string };
  reason?: string;
  keywords?: string[];
};
export type AccessRequestInput = { version: 2; goal: string; entries: LoginEntryInput[] };
type AccessRequest = Omit<AccessRequestInput, "entries"> & {
  id: string;
  path: string;
  identity: string;
  state: string;
  createdAt: string;
  entries: Array<LoginEntryInput & { id: string }>;
};
export type AccessRequestStatus = {
  path: string;
  state: string;
  resolved: Array<{ entryId?: string; reference: string }>;
};

/** Live invocation authority; never serialized into extension worker arguments. */
export type AutofillAuthority = { assertCurrent(): void; signal?: AbortSignal };

/** Adapter must enable Agentic Mode and exclusively lock the tab during fill. */
export interface AgenticAutofillExtension {
  readiness?(): Promise<ExtResult<{ status: "ready" }>>;
  createAccessRequest(
    p: {
      accessToken: string;
      integrationKey: string;
      requests: AccessRequestInput;
    },
    authority: AutofillAuthority,
  ): Promise<ExtResult<{ accessRequest: AccessRequest; appLink: string }>>;
  getAccessRequestStatus(p: {
    accessToken: string;
    integrationKey: string;
    accessRequestUUID: string;
  }): Promise<ExtResult<AccessRequestStatus>>;
  fillCredential(
    p: {
      accessToken: string;
      integrationKey: string;
      resourcePath: string;
      tab: { targetId: string; profile?: string };
    },
    authority: AutofillAuthority,
  ): Promise<ExtResult<{ status: "fill_submitted" }>>;
}

/** Host session-work admission for one accepted request; an id, never authority. */
export type AutofillWork = { id: string; recoverable: boolean };

export type AutofillRequest = {
  connectionPath: string;
  integrationKeyFingerprint: string;
  scope: string;
  request: AccessRequest;
  status: AccessRequestStatus;
  openedAt?: number;
  pollingEnded?: boolean;
  work?: AutofillWork;
  /** The service-owned checker owns this request until it publishes or ends; survives restarts. */
  checking?: true;
  checkRetries?: number;
};
