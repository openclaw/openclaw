---
summary: "OpenClaw Gateway CLI (`openclaw gateway`) — run, query, and discover gateways"
read_when:
  - Running the Gateway from the CLI (dev or servers)
  - Debugging Gateway auth, bind modes, and connectivity
  - Discovering gateways via Bonjour (local + wide-area DNS-SD)
  - Integrating an external Gateway process supervisor
title: "Gateway"
sidebarTitle: "Gateway"
---

The Gateway is the OpenClaw server for channels, nodes, sessions, and hooks. Use
`openclaw gateway` to run it, manage its service, and check its health.
[`openclaw daemon`](/cli/daemon) is a legacy alias for the service commands.

## Gateway CLI pages

| Page                                                            | Use it to                                                           |
| --------------------------------------------------------------- | ------------------------------------------------------------------- |
| [Run the Gateway](/cli/gateway/running)                         | Start the Gateway, set its run options, or read its shared token.   |
| [Manage the Gateway service](/cli/gateway/service)              | Install, start, stop, or repair the background service.             |
| [Restart and supervision](/cli/gateway/restart-and-supervision) | Restart the Gateway or run it under an external supervisor.         |
| [Query a running Gateway](/cli/gateway/query)                   | Check health and status, export diagnostics, or call an RPC method. |
| [Discover gateways](/cli/gateway/discovery)                     | Find gateways on your network with mDNS or wide-area DNS-SD.        |

`openclaw gateway install` starts the service but does not wait until it is ready.
Run `openclaw gateway start` when your next step needs a ready Gateway.

For config keys, see [Configuration](/gateway/configuration). For network
discovery, see [Discovery overview](/gateway/discovery) and
[Bonjour](/gateway/bonjour).

## Where each section moved

Older links to this page lead here. Follow the link to the current section.

- <a id="run-the-gateway" /><a id="startup-behavior" />[Run the Gateway](/cli/gateway/running#run-the-gateway)
- <a id="options" /><a id="param-port" /><a id="param-bind" /><a id="param-token" /><a id="param-auth" /><a id="param-password" /><a id="param-tailscale" /><a id="param-allow-unconfigured" /><a id="param-dev" /><a id="param-ambient-channels" /><a id="param-dev-ambient-channels" /><a id="param-reset" /><a id="param-force" /><a id="param-verbose" /><a id="param-cli-backend-logs" /><a id="param-ws-log" /><a id="param-compact" /><a id="param-raw-stream" />[Run options](/cli/gateway/running#options)
- <a id="reveal-the-configured-token" />[Reveal the configured token](/cli/gateway/running#reveal-the-configured-token)
- <a id="restart-the-gateway" />[Restart the Gateway](/cli/gateway/restart-and-supervision#restart-the-gateway)
- <a id="install-identity" />[Install identity](/cli/gateway/restart-and-supervision#install-identity)
- <a id="external-supervisors" />[External supervisors](/cli/gateway/restart-and-supervision#external-supervisors)
- <a id="gateway-profiling" />[Gateway profiling](/cli/gateway/restart-and-supervision#gateway-profiling)
- <a id="query-a-running-gateway" /><a id="output-modes" /><a id="shared-options" />[Query a running Gateway](/cli/gateway/query#query-a-running-gateway)
- <a id="gateway-health" /><a id="param-port-1" />[`gateway health`](/cli/gateway/query#gateway-health)
- <a id="gateway-usage-cost" /><a id="param-days" /><a id="param-agent" /><a id="param-all-agents" />[`gateway usage-cost`](/cli/gateway/query#gateway-usage-cost)
- <a id="gateway-stability" /><a id="privacy-and-bundle-behavior" /><a id="param-limit" /><a id="param-type" /><a id="param-since-seq" /><a id="param-bundle-path" /><a id="param-export" />[`gateway stability`](/cli/gateway/query#gateway-stability)
- <a id="gateway-diagnostics-export" /><a id="param-log-lines" /><a id="param-log-bytes" /><a id="param-url" /><a id="param-token-1" /><a id="param-password-1" /><a id="param-timeout" /><a id="param-no-stability-bundle" /><a id="param-json" />[`gateway diagnostics export`](/cli/gateway/query#gateway-diagnostics-export)
- <a id="gateway-status" /><a id="status-semantics" /><a id="linux-systemd-auth-drift-checks" /><a id="param-url-1" /><a id="param-port-2" /><a id="param-token-2" /><a id="param-password-2" /><a id="param-timeout-1" /><a id="param-no-probe" /><a id="param-deep" /><a id="param-require-rpc" />[`gateway status`](/cli/gateway/query#gateway-status)
- <a id="gateway-probe" /><a id="interpretation" /><a id="json-output" /><a id="common-warning-codes" /><a id="param-port-3" />[`gateway probe`](/cli/gateway/query#gateway-probe)
- <a id="remote-over-ssh-(mac-app-parity)" /><a id="remote-over-ssh-mac-app-parity" /><a id="param-ssh" /><a id="param-ssh-auto" />[Remote over SSH](/cli/gateway/query#remote-over-ssh-mac-app-parity)
- <a id="gateway-call-%3Cmethod%3E" /><a id="gateway-call-&lt;method&gt;" /><a id="param-params" /><a id="param-url-2" /><a id="param-port-4" /><a id="param-token-3" /><a id="param-password-3" /><a id="param-timeout-2" /><a id="param-expect-final" /><a id="param-json-1" />[`gateway call <method>`](/cli/gateway/query#gateway-call-%3Cmethod%3E)
- <a id="gateway-suspend" />[`gateway suspend`](/cli/gateway/query#gateway-suspend)
- <a id="gateway-resume-%3Csuspensionid%3E" /><a id="gateway-resume-&lt;suspensionid&gt;" />[`gateway resume <suspensionId>`](/cli/gateway/query#gateway-resume-%3Csuspensionid%3E)
- <a id="manage-the-gateway-service" /><a id="command-options" /><a id="lifecycle-behavior" />[Manage the Gateway service](/cli/gateway/service#manage-the-gateway-service)
- <a id="recover-an-unreadable-native-service-definition" />[Recover an unreadable native service definition](/cli/gateway/service#recover-an-unreadable-native-service-definition)
- <a id="lifecycle-requests-from-gateway-chat" />[Stop or restart from chat](/cli/gateway/service#lifecycle-requests-from-gateway-chat)
- <a id="service-runtime" />[Service runtime](/cli/gateway/service#service-runtime)
- <a id="install-with-a-wrapper" />[Install with a wrapper](/cli/gateway/service#install-with-a-wrapper)
- <a id="managed-gateway-heap-sizing" />[Managed Gateway heap sizing](/cli/gateway/service#managed-gateway-heap-sizing)
- <a id="auth-and-secretrefs-at-install-time" />[Auth and SecretRefs at install time](/cli/gateway/service#auth-and-secretrefs-at-install-time)
- <a id="discover-gateways-(bonjour)" /><a id="discover-gateways-bonjour" /><a id="gateway-discover" /><a id="param-timeout-3" /><a id="param-json-2" />[Discover gateways](/cli/gateway/discovery#discover-gateways-bonjour)

## Related

- [CLI reference](/cli)
- [Gateway runbook](/gateway)
