---
summary: "OpenClaw initial access threats (AML.TA0004): T-ACCESS-001, T-ACCESS-002, T-ACCESS-003"
title: "Initial access (AML.TA0004)"
read_when:
  - Reviewing initial access threats against an OpenClaw deployment
  - Working on mitigations for T-ACCESS-001, T-ACCESS-002, T-ACCESS-003
---

Threats in the initial access tactic (AML.TA0004) of [MITRE ATLAS](https://atlas.mitre.org/). The [threat model index](/security/THREAT-MODEL-ATLAS) has the trust boundaries, risk matrix, and recommendations.

## T-ACCESS-001: Pairing code interception

| Attribute               | Value                                                                                                 |
| ----------------------- | ----------------------------------------------------------------------------------------------------- |
| **ATLAS ID**            | AML.T0040 - AI Model Inference API Access                                                             |
| **Description**         | Attacker intercepts a pairing code during the pairing window (1h DM/generic pairing, 5m node pairing) |
| **Attack vector**       | Shoulder surfing, network sniffing, social engineering                                                |
| **Affected components** | Device pairing system                                                                                 |
| **Current mitigations** | 1h TTL (DM/generic pairing), 5m TTL (node pairing); codes sent via the existing channel               |
| **Residual risk**       | Medium - pairing window exploitable                                                                   |
| **Recommendations**     | Reduce pairing window, add a confirmation step                                                        |

## T-ACCESS-002: AllowFrom spoofing

| Attribute               | Value                                                                                                                                                                                                                   |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **ATLAS ID**            | AML.T0040 - AI Model Inference API Access                                                                                                                                                                               |
| **Description**         | Attacker spoofs an allowed sender identity on a channel                                                                                                                                                                 |
| **Attack vector**       | Channel-dependent - phone number spoofing, username impersonation                                                                                                                                                       |
| **Affected components** | Per-channel AllowFrom validation                                                                                                                                                                                        |
| **Current mitigations** | Channel-specific identity verification. Identifiers are graded `verified`, `asserted`, `unverified`, or `mutable`, and matching needs at least `asserted` by default. The security audit warns about `mutable` entries. |
| **Residual risk**       | Medium - some channels remain vulnerable to spoofing                                                                                                                                                                    |
| **Recommendations**     | Extend `verified` identifiers to more channels; document channel-specific risks                                                                                                                                         |

## T-ACCESS-003: Token theft

| Attribute               | Value                                                              |
| ----------------------- | ------------------------------------------------------------------ |
| **ATLAS ID**            | AML.T0040 - AI Model Inference API Access                          |
| **Description**         | Attacker steals authentication tokens from config/credential files |
| **Attack vector**       | Malware, unauthorized device access, config backup exposure        |
| **Affected components** | Channel/provider credential storage, config storage                |
| **Current mitigations** | File permissions                                                   |
| **Residual risk**       | High - tokens stored in plaintext on disk                          |
| **Recommendations**     | Implement token encryption at rest, add token rotation             |
