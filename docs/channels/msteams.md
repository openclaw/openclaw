---
summary: "Microsoft Teams bot support status, capabilities, and configuration"
read_when:
  - Working on Microsoft Teams channel features
title: "Microsoft Teams"
---

Connect OpenClaw to Microsoft Teams through an Azure bot. It supports text, DM attachments, polls, and approval cards. Sending files to channels and group chats needs [extra Microsoft Graph permissions](/channels/msteams/messaging#sending-files-in-group-chats).

<CardGroup cols={3}>
  <Card title="Setup" icon="rocket" href="/channels/msteams/setup">
    Register the bot and install the Teams app.
  </Card>
  <Card title="Pairing" icon="link" href="/channels/pairing">
    Teams DMs default to pairing mode.
  </Card>
  <Card title="Channel troubleshooting" icon="wrench" href="/channels/troubleshooting">
    Cross-channel diagnostics and repair playbooks.
  </Card>
</CardGroup>

## What each page covers

- <a id="bundled-plugin" /><a id="quick-setup" /><a id="goals" /><a id="how-it-works" /><a id="step-1%3A-create-azure-bot" /><a id="step-1-create-azure-bot" /><a id="step-2%3A-get-credentials" /><a id="step-2-get-credentials" /><a id="step-3%3A-configure-messaging-endpoint" /><a id="step-3-configure-messaging-endpoint" /><a id="step-4%3A-enable-teams-channel" /><a id="step-4-enable-teams-channel" /><a id="step-5%3A-build-teams-app-manifest" /><a id="step-5-build-teams-app-manifest" /><a id="step-6%3A-configure-openclaw" /><a id="step-6-configure-openclaw" /><a id="step-7%3A-run-the-gateway" /><a id="step-7-run-the-gateway" /><a id="local-development-(tunneling)" /><a id="local-development-tunneling" /><a id="testing-the-bot" /><a id="references" />[Microsoft Teams setup](/channels/msteams/setup) — install the plugin, register the bot and Teams app, and run against a dev tunnel.
- <a id="config-writes" /><a id="access-control-(dms-%2B-groups)" /><a id="access-control-dms-+-groups" /><a id="team-and-channel-ids-(common-gotcha)" /><a id="team-and-channel-ids-common-gotcha" /><a id="private-channels" />[Microsoft Teams access control](/channels/msteams/access-control) — DM and group policy, team and channel allowlists, and conversation IDs.
- <a id="federated-authentication-(certificate-plus-managed-identity)" /><a id="federated-authentication-certificate-plus-managed-identity" /><a id="option-a%3A-certificate-based-authentication" /><a id="option-a-certificate-based-authentication" /><a id="option-b%3A-azure-managed-identity" /><a id="option-b-azure-managed-identity" /><a id="aks-workload-identity-setup" /><a id="auth-type-comparison" />[Microsoft Teams authentication](/channels/msteams/authentication) — certificate and managed identity auth instead of a client secret.
- <a id="current-teams-rsc-permissions-(manifest)" /><a id="current-teams-rsc-permissions-manifest" /><a id="example-teams-manifest-(redacted)" /><a id="example-teams-manifest-redacted" /><a id="manifest-caveats-(must-have-fields)" /><a id="manifest-caveats-must-have-fields" /><a id="updating-an-existing-app" /><a id="capabilities%3A-rsc-only-vs-graph" /><a id="capabilities-rsc-only-vs-graph" /><a id="with-teams-rsc-only-(app-installed%2C-no-graph-api-permissions)" /><a id="with-teams-rsc-only-app-installed-no-graph-api-permissions" /><a id="with-teams-rsc-%2B-microsoft-graph-application-permissions" /><a id="with-teams-rsc-+-microsoft-graph-application-permissions" /><a id="rsc-vs-graph-api" /><a id="graph-enabled-media-%2B-history" /><a id="graph-enabled-media-+-history" /><a id="channel%2Fgroup-file-recovery-(graphmediafallback)" /><a id="channel/group-file-recovery-graphmediafallback" />[Microsoft Teams manifest and permissions](/channels/msteams/manifest-and-permissions) — the app manifest, RSC permissions, and the Graph permissions each capability needs.
- <a id="environment-variables" /><a id="history-context" /><a id="teams-cloud-and-service-url-support" /><a id="configuration" />[Microsoft Teams configuration](/channels/msteams/configuration) — `channels.msteams` keys, environment variables, and history limits.
- <a id="formatting" /><a id="routing-and-sessions" /><a id="reply-style%3A-threads-vs-posts" /><a id="reply-style-threads-vs-posts" /><a id="resolution-precedence" /><a id="thread-context-preservation" /><a id="attachments-and-images" /><a id="sending-files-in-group-chats" /><a id="why-group-chats-need-sharepoint" /><a id="setup" /><a id="sharing-behavior" /><a id="fallback-behavior" /><a id="files-stored-location" />[Microsoft Teams message behavior](/channels/msteams/messaging) — session routing, reply style, attachments, and file sending.
- <a id="member-info-action" /><a id="native-approval-cards" /><a id="polls-(adaptive-cards)" /><a id="polls-adaptive-cards" /><a id="presentation-cards" /><a id="target-formats" /><a id="proactive-messaging" />[Microsoft Teams cards and actions](/channels/msteams/cards-and-actions) — approvals, polls, presentation cards, member info, and target formats.
- <a id="known-limitations" /><a id="webhook-timeouts" /><a id="troubleshooting" /><a id="common-issues" /><a id="manifest-upload-errors" /><a id="rsc-permissions-not-working" />[Microsoft Teams troubleshooting](/channels/troubleshooting-teams-slack-telegram#microsoft-teams) — common failures, webhook limits, manifest errors, and RSC permissions.

## Related

<CardGroup cols={2}>
  <Card title="Channels Overview" icon="list" href="/channels">
    All supported channels.
  </Card>
  <Card title="Pairing" icon="link" href="/channels/pairing">
    DM authentication and pairing flow.
  </Card>
  <Card title="Groups" icon="users" href="/channels/groups">
    Group chat behavior and mention gating.
  </Card>
  <Card title="Channel routing" icon="route" href="/channels/channel-routing">
    Session routing for messages.
  </Card>
  <Card title="Configuration reference" icon="sliders" href="/gateway/config-channels/workplace-chat">
    Teams fields in the channel configuration reference.
  </Card>
  <Card title="Security" icon="shield" href="/gateway/security">
    Access model and hardening.
  </Card>
  <Card title="Microsoft Teams meetings plugin" icon="video" href="/plugins/teams-meetings">
    Joining Teams meetings as a guest.
  </Card>
</CardGroup>
