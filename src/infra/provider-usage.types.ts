export type UsageWindow = {
  label: string;
  groupLabel?: string;
  usedPercent: number;
  resetAt?: number;
};

export type ProviderUsageBilling =
  | {
      type: "balance";
      label?: string;
      amount: number;
      unit: string;
    }
  | {
      type: "spend";
      label?: string;
      amount: number;
      unit: string;
      period?: string;
      resetAt?: number;
    }
  | {
      type: "budget";
      label?: string;
      used: number;
      limit: number;
      unit: string;
      period?: string;
      resetAt?: number;
    };

export type ProviderUsageCostDaily = {
  date: string;
  amount: number;
  requests?: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  totalTokens: number;
};

export type ProviderUsageModelBreakdown = Omit<ProviderUsageCostDaily, "date" | "amount"> & {
  name: string;
};

export type ProviderUsageResetCredit = {
  id: string;
  expiresAt?: number;
  grantedAt?: number;
  title?: string;
};

export type ProviderUsageResetCredits = {
  availableCount: number;
  credits?: ProviderUsageResetCredit[];
};

export type ProviderUsageSnapshot = {
  provider: UsageProviderId;
  displayName: string;
  windows: UsageWindow[];
  billing?: ProviderUsageBilling[];
  resetCredits?: ProviderUsageResetCredits;
  costHistory?: {
    unit: string;
    periodDays: number;
    scope?: string;
    daily: ProviderUsageCostDaily[];
    models: ProviderUsageModelBreakdown[];
    categories: {
      name: string;
      amount: number;
    }[];
  };
  summary?: string;
  plan?: string;
  accountEmail?: string;
  authProfileId?: string;
  error?: string;
};

export type UsageSummary = {
  updatedAt: number;
  providers: ProviderUsageSnapshot[];
  refreshing?: boolean;
};

export type UsageProviderId = string;
