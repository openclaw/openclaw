---
summary: "Let an agent select or create a Control UI theme"
title: "Theme"
sidebarTitle: "Theme"
read_when:
  - You want an agent to change your OpenClaw theme
  - You want to create a custom theme and apply it in one call
  - You need the theme catalog and profile selection contract
---

The `theme` tool lets an agent list, inspect, select, and create themes for the
Control UI. For example, ask it to "make this look like an alien spacecraft."

Themes change the look of the Control UI and the iOS app, not the CLI or the other native apps. The
tool is part of the coding and messaging profiles and `group:ui`. It is not offered
when `gateway.controlUi.enabled` is `false`. A theme is saved to your user profile,
so the agent needs to know who asked. No browser has to be open.

## Select a theme

Ask the agent to list available themes or choose one for you:

```json
{ "action": "list" }
```

```json
{ "action": "set", "id": "space-pack/xenovessel", "mode": "dark" }
```

Use an ID returned by `list`. Plugin IDs are qualified as
`<pluginId>/<themeId>`; personal themes use `user/<slug>`.

## Actions

| Action   | Inputs                                       | Result                                                                                                                                 |
| -------- | -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `list`   | None                                         | Available themes, descriptions, supported modes, sources, and the current selection.                                                   |
| `get`    | Optional `id`                                | Current selection and the requested theme, including its editable definition when available. Without `id`, inspects the current theme. |
| `set`    | `id` and/or `mode`                           | Saves profile overrides and returns the resulting selection.                                                                           |
| `import` | `id`, `definition`; optional `apply`, `mode` | Saves a personal theme. `apply: true` selects it in the same call.                                                                     |

Every action accepts an optional `user`, the person's verified `requester_profile.id`.
It is required when several people have steered the turn. Reads and changes apply
only to that person's profile.

`mode` is `system`, `light`, or `dark`. Pass `null` for `id` or `mode` to clear your
choice and use the Gateway setting:

```json
{ "action": "set", "id": null, "mode": null }
```

If you pick a theme with only one palette, its mode is selected too. Asking for a
mode the theme does not support is an error.

In the result, `current.mode` is your saved preference and `current.effectiveMode` is
the variant in use, when it can be known without a browser.

## Create and apply a personal theme

`import` accepts a lowercase slug of up to 64 characters using letters,
numbers, hyphens, and underscores. Reimporting the same slug updates that
personal theme. `apply` defaults to `false`.

A definition requires a name, a short description, and at least one complete
`light` or `dark` palette. Each palette uses the semantic colors shown below
and may include `font-sans` and `font-mono`. Use CSS color values such as hex,
`rgb()`, `hsl()`, or `oklch()`. Use fonts installed on your device; a theme cannot
load external stylesheets or resources.

These fields are optional:

| Field              | Values                                                   | Default                               | Effect                                                                         |
| ------------------ | -------------------------------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------ |
| `mascot`           | `"claw"`, `"none"`                                       | `"claw"`                              | `"none"` hides the lobster and visiting lobsters.                              |
| `brandName`        | 1–80 printable characters                                | "OpenClaw"                            | Display name in the UI.                                                        |
| `brandIcon`        | `"claw"`, `"mark"`                                       | Follows `mascot`                      | `"mark"` is a neutral icon. Plugin themes can also use their own icon artwork. |
| `workingIndicator` | `"claw"`, `"dots"`, `"brand"`, `"none"`                  | Claw with the mascot, dots without it | Indicator while the agent works. `"brand"` uses the brand icon.                |
| `lobsterdex`       | boolean                                                  | `true`                                | Show the Lobsterdex entry. Hiding it does not delete discoveries.              |
| `communityLinks`   | boolean                                                  | `true`                                | Show community links.                                                          |
| `workingPhrases`   | Up to 24 phrases of 1–24 characters                      | Built-in phrases                      | Status phrases for long waits. `[]` hides them. Not translated.                |
| `critters`         | `"penguin"`, `"fedora"`                                  | none                                  | Extra visitors on the composer while **Lobster visits** is on.                 |
| `avatarHat`        | `"fedora"`, `"crown"`, `"santa"`, `"party"`, `"pumpkin"` | none                                  | An occasional hat on agent avatars.                                            |

Write colors as `rgb(20 30 40 / 50%)` or `rgba(20, 30, 40, 0.5)`. Quote font names
that contain punctuation or a CSS keyword, or that start with a digit, such as
`"123 Font", monospace`. Invalid colors and font lists are rejected.

This example creates and activates a dark theme in one call:

```json
{
  "action": "import",
  "id": "xenovessel",
  "apply": true,
  "mode": "dark",
  "definition": {
    "name": "Xenovessel",
    "description": "Indigo spacecraft surfaces, lime controls, cyan highlights, and monospace typography.",
    "mascot": "none",
    "brandName": "Mission Control",
    "brandIcon": "mark",
    "workingIndicator": "dots",
    "lobsterdex": false,
    "communityLinks": false,
    "workingPhrases": ["Navigating", "Calibrating", "Scanning"],
    "critters": ["penguin", "fedora"],
    "avatarHat": "fedora",
    "dark": {
      "background": "#090818",
      "foreground": "#e8f2ff",
      "card": "#12112b",
      "card-foreground": "#e8f2ff",
      "popover": "#171533",
      "popover-foreground": "#e8f2ff",
      "primary": "#c7ff3d",
      "primary-foreground": "#172300",
      "secondary": "#28234a",
      "secondary-foreground": "#e8f2ff",
      "muted": "#211e39",
      "muted-foreground": "#aca6cc",
      "accent": "#4ce9ef",
      "accent-foreground": "#042b30",
      "destructive": "#ff698b",
      "destructive-foreground": "#290711",
      "border": "#40385e",
      "input": "#40385e",
      "ring": "#c7ff3d",
      "font-sans": "ui-monospace, monospace",
      "font-mono": "ui-monospace, monospace"
    }
  }
}
```

Limits: 80 characters for the name, 320 for the description, and 4096 bytes for the
whole definition.

## Plugin themes and hot reload

Plugins can add themes through their [manifest](/plugins/manifest/surfaces#themes),
including their own SVG artwork and canvas backgrounds. The list updates when you
enable, disable, or reload the plugin. No Gateway restart is needed.

If your selected plugin theme becomes unavailable, a fallback is shown.
`current.requestedId` names your choice and `current.id` names the fallback.
Re-enable the plugin or choose another theme.

## Related

- [Plugin theme declarations](/plugins/manifest/surfaces#themes)
- [Manage plugins](/plugins/manage-plugins)
- [Control UI](/web/control-ui)
- [Screen tool](/tools/screen)
