import type { ProviderRefusalReview } from "@openclaw/llm-core/diagnostics";

export type SessionProviderReview = {
  id: string;
  sessionId: string;
  runId: string;
  provider: string;
  model: string;
  runtimeId: string;
  api?: string;
  review?: ProviderRefusalReview;
  nativeThreadId?: string;
  nativeTurnId?: string;
};

export type SessionProviderReviewComparison = {
  sessionKey: string;
  sessionId: string;
  lifecycleRevision?: string;
  expectedReview: Readonly<SessionProviderReview> | undefined;
  nextReview: SessionProviderReview | undefined;
};
