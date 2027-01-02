import type { Result } from "@openclaw/normalization-core/result";

export type UserPreferenceError =
  | { code: "conflict" }
  | { code: "invalid-entry-count" }
  | { code: "invalid-key" | "invalid-value" | "value-too-large"; key: string }
  | {
      code: "profile-key-limit";
      limit: number;
      currentCount: number;
    };

export type PreparedUserPreferenceUpdate = {
  cronFailure?: { jobId: string; failedAtMs: number; adopt: boolean };
  serialized: Array<{ prefKey: string; valueJson: string }>;
  deletionKeys: string[];
  expected: Array<{ prefKey: string; valueJson: string | null }>;
  organizationPolicy?: string | null;
};

export type CanonicalUserPreferences = {
  profileId: string;
  entries: Record<string, unknown>;
};

export type UserPreferenceCoauthorMutation = {
  kind: "user-preference-coauthor";
  profileId: string;
};

export type UserPreferenceWorkerOperations = {
  "userPreferences.write": {
    input: { profileId: string; update: PreparedUserPreferenceUpdate };
    output:
      | Result<{ profileId: string; acknowledgedAtMs?: number }, UserPreferenceError>
      | undefined;
  };
};
