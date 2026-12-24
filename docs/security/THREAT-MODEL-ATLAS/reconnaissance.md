---
summary: "OpenClaw reconnaissance threats (AML.TA0002): T-RECON-001, T-RECON-002"
title: "Reconnaissance (AML.TA0002)"
read_when:
  - Reviewing reconnaissance threats against an OpenClaw deployment
  - Working on mitigations for T-RECON-001, T-RECON-002
---

Threats in the reconnaissance tactic (AML.TA0002) of [MITRE ATLAS](https://atlas.mitre.org/). The [threat model index](/security/THREAT-MODEL-ATLAS) has the trust boundaries, risk matrix, and recommendations.

## T-RECON-001: Agent endpoint discovery

| Attribute               | Value                                                                |
| ----------------------- | -------------------------------------------------------------------- |
| **ATLAS ID**            | AML.T0006 - Active Scanning                                          |
| **Description**         | Attacker scans for exposed OpenClaw gateway endpoints                |
| **Attack vector**       | Network scanning, Shodan queries, DNS enumeration                    |
| **Affected components** | Gateway, exposed API endpoints                                       |
| **Current mitigations** | Tailscale auth option, bind to loopback by default                   |
| **Residual risk**       | Medium - public gateways discoverable                                |
| **Recommendations**     | Document secure deployment, add rate limiting on discovery endpoints |

<a id="t-recon-002-channel-integration-probing" />

## T-RECON-002: Channel integration discovery

| Attribute               | Value                                                              |
| ----------------------- | ------------------------------------------------------------------ |
| **ATLAS ID**            | AML.T0006 - Active Scanning                                        |
| **Description**         | Attacker checks messaging channels to identify AI-managed accounts |
| **Attack vector**       | Sending test messages, observing response patterns                 |
| **Affected components** | All channel integrations                                           |
| **Current mitigations** | None specific                                                      |
| **Residual risk**       | Low - limited value from discovery alone                           |
| **Recommendations**     | Consider response timing randomization                             |
