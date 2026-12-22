export type MemoryReference = {
  providerId: string;
  id: string;
  revision?: string;
  fragment?: string;
};
export type MemoryCitation = {
  label: string;
  reference?: MemoryReference;
  url?: string;
  startLine?: number;
  endLine?: number;
};
export type MemorySearchHit = {
  reference: MemoryReference;
  excerpt: string;
  score?: number;
  source?: string;
  citations?: MemoryCitation[];
  automaticRecall?: {
    eligible: boolean;
    projectKeys?: readonly string[];
    triggers?: string;
    importance?: number;
  };
};
export type MemorySearchPage = {
  hits: MemorySearchHit[];
  nextCursor?: string;
  coverage?: "complete" | "partial";
  warning?: string;
};
export type MemorySearchRequest = {
  query: string;
  maxResults?: number;
  minScore?: number;
  cursor?: string;
  sources?: ("memory" | "sessions")[];
  lexicalOnly?: boolean;
  activeProjectKeys?: readonly string[];
};
type MemoryGetRequest = { reference: MemoryReference; from?: number; lines?: number };
type MemoryGetResult =
  | {
      status: "ok";
      reference: MemoryReference;
      text: string;
      citations?: MemoryCitation[];
      truncated?: boolean;
      from?: number;
      lines?: number;
      nextFrom?: number;
    }
  | { status: "not_found" };
export type MemoryHealth = {
  status: "ready" | "degraded" | "unavailable";
  message?: string;
  details?: Record<string, unknown>;
};
type MemoryCandidateRequest = {
  message?: { text: string; projectKeys?: readonly string[]; maxChars?: number };
  kind: "trigger" | "project";
  limit?: number;
  activeProjectKeys?: readonly string[];
};
export type MemoryStoreFieldName =
  | "title"
  | "tags"
  | "excerpt"
  | "kind"
  | "subject"
  | "attribution";
export type MemoryStoreFieldRequirement = {
  field: MemoryStoreFieldName;
  required?: boolean;
  description?: string;
  values?: readonly string[];
};
export type MemoryStoreRequest = {
  text: string;
  title?: string;
  tags?: readonly string[];
  origin?: "tool" | "flush" | "capture";
  excerpt?: string;
  kind?: string;
  subject?: string;
  attribution?: string;
};
export type MemoryStoreResult =
  | { status: "stored"; reference: MemoryReference }
  | { status: "rejected"; reason: string };
export type MemoryProviderCapabilities = {
  sources: readonly ("memory" | "sessions")[];
  pagination: boolean;
  candidates: readonly ("trigger" | "project")[];
  projectFilter: boolean;
  store?: boolean;
  storeFields?: readonly MemoryStoreFieldRequirement[];
};

export type MemoryProviderHandle = {
  capabilities: MemoryProviderCapabilities;
  search(request: MemorySearchRequest): Promise<MemorySearchPage>;
  get(request: MemoryGetRequest): Promise<MemoryGetResult>;
  health(): Promise<MemoryHealth>;
  candidates?(request: MemoryCandidateRequest): Promise<MemorySearchPage>;
  refresh?(): Promise<void>;
  store?(request: MemoryStoreRequest): Promise<MemoryStoreResult>;
  close(): Promise<void>;
};
