---
summary: "Manage Gateway skills from the macOS app's Dashboard"
read_when:
  - Managing skills from the macOS app
  - Changing skills gating or install behavior
title: "Skills (macOS)"
---

Open **Dashboard → Skills** to manage skills for the connected Gateway. The macOS app uses
the same page as the browser [Control UI](/web/control-ui). Select the right Gateway first.

## Install a skill

Search ClawHub, open a result to check its publisher and version, then install it. Skills
install on the Gateway host. To install on this Mac's local Gateway, select it in
**Gateways** or choose Local mode in **Connection… → Connection**.

- **Review** audit results allow installation and show the audit text. **Blocked** or
  unavailable security checks stop it. See [ClawHub release trust](/cli/skills#release-trust).
- Results that offer only **Install** have no detail page. Unscanned sources are labeled.
- `security.installPolicy` can also stop an install. For a `warn` result, review it with the
  matching CLI command, or change the policy, then retry.

When a skill needs other tools, the Gateway picks one installer: Homebrew if
`skills.install.preferBrew` is on (the default), then `uv`, the Node manager in
`skills.install.nodeManager`, Homebrew, `go`, or a download. If only downloads are
available, you choose one.

## Configure a skill

Enable a skill or set its API key and environment in the Dashboard. These settings are
stored on the Gateway under `skills.entries.<skillKey>`.

Use **Refresh** to see changes to skill files or connected Macs.

## Related

- [Skills](/tools/skills)
- [macOS app](/platforms/macos)
