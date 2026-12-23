---
summary: "What a cloud worker can reach, which credentials it receives, and which stay on the Gateway"
title: "Cloud worker security model"
read_when: "You are reviewing what a cloud worker can reach and which credentials leave the Gateway."
---

What a cloud worker can do, and what never leaves the Gateway.

## Security model

- **Turns run on the Gateway.** The model, prompt, transcript, and tool policy stay there. The remote machine receives only commands and file operations.
- **Model credentials stay on the Gateway.** They are never sent to the worker. Crabbox AWS machines with an instance role are rejected.
- **Worker credentials are temporary.** Each dispatch creates a credential for one session. The Gateway stores only its hash. A stale worker that reconnects is refused.
- **Enrollment is single-use.** A setup credential enrolls one device for one environment, and is revoked if enrollment fails or times out.
- **Setup commands should not contain credentials.** Use [setup secrets](/gateway/config-cloud-workers#setup-secrets) instead.
- **GitHub publication happens on the Gateway.** Tokens are not written to command arguments, remote URLs, `.git/config`, or transcripts. Repository hooks do not run.
- **Outbound network access is your provider's policy.** OpenClaw does not change provider firewalls. Restrict outbound traffic there if the work requires it.

### Codex on a node

Codex needs three things: an allowed `codex.exec-server.stdio.v1` command, approved pairing, and approval for the launch.

| Approval         | Covers                                                                                                       |
| ---------------- | ------------------------------------------------------------------------------------------------------------ |
| **Allow once**   | One launch.                                                                                                  |
| **Allow always** | Later launches in the same session placement and workspace, for up to 30 days or until the Gateway restarts. |

<Warning>
Approving the launch does not override [Codex's native execution permissions](/plugins/codex-harness/placement#native-execution-permissions). The workspace is not an OS sandbox. Use a separate low-privilege node account to limit what the exec-server itself can access.
</Warning>

## Related

- [Cloud workers](/gateway/cloud-workers)
- [Operator scopes](/gateway/operator-scopes)
- [Sandboxing](/gateway/sandboxing)
