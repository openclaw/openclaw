---
doc-schema-version: 1
summary: "Where to find guides for the QA tools: commands, test runs, channel setup, new scenarios, and reports"
read_when:
  - Understanding how the QA stack fits together
  - Extending qa-lab, qa-channel, or a transport adapter
  - Adding repo-backed QA scenarios
  - Building higher-realism QA automation around the Gateway dashboard
title: "QA overview"
---

The QA tools test OpenClaw through real or simulated chat channels. They are for contributors and need a source checkout.

- `extensions/qa-channel`: a simulated message channel with DMs, channels, threads, reactions, edits, and deletes.
- `extensions/qa-lab`: the debugger UI, scenario runners, and live channel tests. It writes a Markdown report.
- `qa/`: the scenario files.
- [Mantis](/concepts/mantis): before and after checks for bugs that need a real channel, browser screenshots, or a VM.

| Page                                                                                | Read it to                                                                                                    |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| [Command surface](/concepts/qa-e2e-automation/command-surface)                      | Find the right `qa` command or profile.                                                                       |
| [Operator flow](/concepts/qa-e2e-automation/operator-flow)                          | Start QA Lab, or run the observability, Matrix, Mantis, or Slack desktop tests, or check the credential pool. |
| [Scenario coverage](/concepts/qa-e2e-automation/scenario-coverage)                  | Choose what a run covers, or use a Multipass VM.                                                              |
| [Channel QA reference](/concepts/qa-e2e-automation/channel-qa-reference)            | Run the Buzz, Telegram, or Discord tests, or see the flags that all live channels accept.                     |
| [Slack QA](/concepts/qa-e2e-automation/slack-qa)                                    | Run the Slack tests or set up their workspace.                                                                |
| [WhatsApp QA and credentials](/concepts/qa-e2e-automation/whatsapp-and-credentials) | Run the WhatsApp tests or get credentials from the Convex pool.                                               |
| [Extending the QA stack](/concepts/qa-e2e-automation/extending-the-stack)           | Add scenarios, a mock provider, a transport adapter, or a channel.                                            |
| [QA reporting](/concepts/qa-e2e-automation/qa-reporting)                            | Read a report or an evidence file.                                                                            |

<a id="where-each-section-moved" />

## Find a topic

- <a id="command-surface" />[Command surface](/concepts/qa-e2e-automation/command-surface#command-surface)
- <a id="profile-backed-qa-run" />[Profile-backed `qa run`](/concepts/qa-e2e-automation/command-surface#profile-backed-qa-run)
- <a id="operator-flow" />[Operator flow](/concepts/qa-e2e-automation/operator-flow#operator-flow)
- <a id="observability-smokes" />[Observability smokes](/concepts/qa-e2e-automation/operator-flow#observability-smokes)
- <a id="matrix-live-lane" />[Matrix live lane](/concepts/qa-e2e-automation/operator-flow#matrix-live-lane)
- <a id="discord-mantis-scenarios" />[Discord Mantis scenarios](/concepts/qa-e2e-automation/operator-flow#discord-mantis-scenarios)
- <a id="mantis-slack-desktop-and-visual-task-runners" />[Mantis Slack desktop and visual-task runners](/concepts/qa-e2e-automation/operator-flow#mantis-slack-desktop-and-visual-task-runners)
- <a id="credential-pool-health-check" />[Credential pool health check](/concepts/qa-e2e-automation/operator-flow#credential-pool-health-check)
- <a id="live-transport-coverage" /><a id="canonical-scenario-coverage" />[Scenario coverage](/concepts/qa-e2e-automation/scenario-coverage#canonical-scenario-coverage)
- <a id="buzz%2C-discord%2C-slack%2C-telegram%2C-and-whatsapp-qa-reference" /><a id="buzz-discord-slack-telegram-and-whatsapp-qa-reference" />[Buzz, Discord, Slack, Telegram, and WhatsApp QA reference](/concepts/qa-e2e-automation/channel-qa-reference#buzz-discord-slack-telegram-and-whatsapp-qa-reference)
- <a id="shared-cli-flags" />[Shared CLI flags](/concepts/qa-e2e-automation/channel-qa-reference#shared-cli-flags)
- <a id="buzz-qa" />[Buzz QA](/concepts/qa-e2e-automation/channel-qa-reference#buzz-qa)
- <a id="telegram-qa" />[Telegram QA](/concepts/qa-e2e-automation/channel-qa-reference#telegram-qa)
- <a id="discord-qa" />[Discord QA](/concepts/qa-e2e-automation/channel-qa-reference#discord-qa)
- <a id="slack-qa" />[Slack QA](/concepts/qa-e2e-automation/slack-qa#slack-qa)
- <a id="setting-up-the-slack-workspace" />[Setting up the Slack workspace](/concepts/qa-e2e-automation/slack-qa#setting-up-the-slack-workspace)
- <a id="whatsapp-qa" />[WhatsApp QA](/concepts/qa-e2e-automation/whatsapp-and-credentials#whatsapp-qa)
- <a id="convex-credential-pool" />[Convex credential pool](/concepts/qa-e2e-automation/whatsapp-and-credentials#convex-credential-pool)
- <a id="repo-backed-seeds" />[Repo-backed seeds](/concepts/qa-e2e-automation/extending-the-stack#repo-backed-seeds)
- <a id="provider-mock-lanes" />[Provider mock lanes](/concepts/qa-e2e-automation/extending-the-stack#provider-mock-lanes)
- <a id="transport-adapters" />[Transport adapters](/concepts/qa-e2e-automation/extending-the-stack#transport-adapters)
- <a id="adding-a-channel" />[Adding a channel](/concepts/qa-e2e-automation/extending-the-stack#adding-a-channel)
- <a id="scenario-helper-names" />[Scenario helper names](/concepts/qa-e2e-automation/extending-the-stack#scenario-helper-names)
- <a id="reporting" />[Reporting](/concepts/qa-e2e-automation/qa-reporting#reporting)

<a id="related-docs" />

## Related

- [Maturity scorecard](/maturity/scorecard)
- [Personal agent benchmark pack](/concepts/personal-agent-benchmark-pack)
- [QA Channel](https://github.com/openclaw/openclaw/blob/main/contributing/channels/qa-channel.md)
- [Testing](https://github.com/openclaw/openclaw/blob/main/contributing/help/testing.md)
- [Dashboard](/web/dashboard)
