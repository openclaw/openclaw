export const ISSUE_TABS = ["all", "requests", "mentions", "system"] as const;
export type IssueTab = (typeof ISSUE_TABS)[number];
