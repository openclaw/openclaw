export const ISSUE_TABS = ["all", "approvals", "mentions", "plugins", "system"] as const;
export type IssueTab = (typeof ISSUE_TABS)[number];
