---
summary: "Structured reply controls, approval event metadata, and exec approval prompts"
read_when:
  - Rendering buttons or selection lists in a Matrix client
  - Delivering exec approvals through Matrix
title: "Matrix rich messages and approvals"
sidebarTitle: "Rich messages"
---

## Reply controls and presentations

Standard Matrix clients show buttons and selection lists as text. OpenClaw-aware
clients can render them as controls. See [Matrix presentation metadata](/channels/matrix-presentation).

## Approval metadata

Approval prompts are normal text messages. OpenClaw-aware clients can also read the approval ID, kind, state, decisions, and details under the `com.openclaw.approval` content key. A long prompt is split across messages; the metadata is on the first one, and only reactions to the first one count.

### Self-hosted push rules for quiet finalized previews

See [Matrix push rules for quiet previews](/channels/matrix-push-rules).

## Exec approvals

Matrix can act as a native approval client. Configure under `channels.matrix.execApprovals` (or `channels.matrix.accounts.<account>.execApprovals` for a per-account override):

- `enabled`: deliver approvals through Matrix-native prompts. Unset or `"auto"` auto-enables once at least one approver can be resolved; set `false` to disable explicitly.
- `approvers`: Matrix user IDs (`@owner:example.org`) allowed to approve exec requests. Falls back to `channels.matrix.dm.allowFrom`.
- `target`: where prompts go. `"dm"` (default) sends to approver DMs; `"channel"` sends to the originating room or DM; `"both"` sends to both.
- `agentFilter` / `sessionFilter`: optional allowlists for which agents/sessions trigger Matrix delivery.

Authorization differs slightly between approval kinds:

- **Exec and system-agent approvals** use `execApprovals.approvers`, falling back to `dm.allowFrom`.
- **Plugin approvals** authorize through `dm.allowFrom` only.

Approvers can react to the approval message:

- ✅ allow once
- ❌ deny
- ♾️ allow always (when the effective exec policy allows it)

Or reply with `/approve <id> allow-once`, `/approve <id> allow-always`, or `/approve <id> deny`.

Only approvers can approve or deny. Channel delivery for exec approvals includes the command text - only enable `channel` or `both` in trusted rooms.

Related: [Exec approvals](/tools/exec-approvals).
