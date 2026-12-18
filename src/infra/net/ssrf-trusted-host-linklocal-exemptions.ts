const podmanGatewayLinkLocalExemptPolicies = new WeakSet<object>();

export function withTrustedHostPodmanGatewayLinkLocalExemption<T extends object>(policy: T): T {
  const exempt = { ...policy };
  podmanGatewayLinkLocalExemptPolicies.add(exempt);
  return exempt;
}

export function hasTrustedHostPodmanGatewayLinkLocalExemption(policy: object | undefined): boolean {
  return policy !== undefined && podmanGatewayLinkLocalExemptPolicies.has(policy);
}
