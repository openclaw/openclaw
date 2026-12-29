---
summary: "Find and publish community-maintained OpenClaw plugins"
read_when:
  - You want to find third-party OpenClaw plugins
  - You want to publish or list your own plugin on ClawHub
title: "Community plugins"
doc-schema-version: 1
---

Community plugins are third-party packages that extend OpenClaw with
channels, tools, providers, hooks, or other capabilities. Use
[ClawHub](/clawhub) as the primary discovery surface for public community
plugins.

## Find plugins

Search ClawHub from the CLI:

```bash
openclaw plugins search "calendar"
```

Install a plugin by name:

```bash
openclaw plugins install <package-name>
```

Install directly from npm:

```bash
openclaw plugins install npm:<package-name>
```

Use [Manage plugins](/plugins/manage-plugins) for common install, update,
inspect, and uninstall examples. Use [`openclaw plugins`](/cli/plugins) for
the full command reference and source-selection rules.

## Publish plugins

Publish public community plugins on ClawHub so OpenClaw users can discover
and install them.

```bash
clawhub package publish your-org/your-plugin --dry-run
clawhub package publish your-org/your-plugin
```

New releases stay hidden from normal install and download until ClawHub review and
verification finish.

Checklist before you publish:

| Requirement          | Why                                                 |
| -------------------- | --------------------------------------------------- |
| Published on ClawHub | Users need `openclaw plugins install` hints to work |
| Public GitHub repo   | Source review, issue tracking, transparency         |
| Setup and usage docs | Users need to know how to configure it              |
| Active maintenance   | Recent updates or responsive issue handling         |

Full publishing contract:

- [ClawHub publishing](/clawhub/publishing) - owners, scopes, releases,
  review, package validation, and package transfer
- [Building plugins](/plugins/building-plugins) - the plugin package shape
  and first publish workflow
- [Plugin manifest](/plugins/manifest) - native plugin manifest fields

## Related

- [Plugins](/tools/plugin) - install, configure, reload, and troubleshoot
- [Manage plugins](/plugins/manage-plugins) - command examples
- [ClawHub publishing](/clawhub/publishing) - publish and release rules
