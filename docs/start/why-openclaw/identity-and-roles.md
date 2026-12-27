---
summary: "Pairing, operator scopes, role ceilings, and the one-gateway-is-one-trust-domain boundary"
title: "Identity and roles"
read_when:
  - You are configuring gateway roles, scopes, or an identity-aware front door
  - You need to know how OpenClaw bounds what a person can reach
  - You are evaluating OpenClaw for multi-tenant use
---

Device-authenticated control-plane clients present signed identities and go through [pairing](/gateway/pairing). Reconnecting with broader device scopes requires approval. Other admission paths include verified front doors and configured local or shared-secret access. With DM policy set to [pairing](/channels/pairing), unknown senders get a pairing code, not the agent. Identity-aware front doors ([Tailscale](/gateway/tailscale), [trusted proxy](/gateway/trusted-proxy-auth), [Cloudflare Access](/gateway/cloudflare-access)) map verified identities to scopes.

Every request needs the [operator scope](/gateway/operator-scopes#scope-levels) for what it does. Methods without a scope classification are denied.

[`gateway.roles`](/gateway/operator-scopes) assigns named roles to people. A role sets which other people's sessions they can see, which agents they can use, and a maximum set of scopes. It never adds scopes to a connection. People without an assignment get the default role; make it deny-all for a hardened deployment. Without `gateway.roles`, there is no role boundary.

[Multi-user sessions](/concepts/multi-user) record a creator, an assignable owner, and the participants. Verified GitHub identity can add `Co-authored-by` credit ([user model](/concepts/user-model)).

Our [security docs](/gateway/security) define the scope: one gateway is one trust domain. Roles organize collaboration between people who already trust each other. For mutually untrusted tenants, run separate gateways with their own state and credentials, ideally under separate OS users or hosts. See the [security trust model](/gateway/security/trust-model).
