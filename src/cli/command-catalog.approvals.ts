export const approvalsCommandPolicies = [
  { commandPath: ["approvals"], policy: { networkProxy: "bypass" } },
  { commandPath: ["exec-approvals"], policy: { networkProxy: "bypass" } },
  ...["approvals", "exec-approvals"].map((primary) => ({
    commandPath: [primary, "reconcile"],
    exact: true,
    policy: {
      configGuard: "skip",
      loadPlugins: "never",
      ensureCliPath: false,
      networkProxy: "bypass",
    } as const,
  })),
] as const;
