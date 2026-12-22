---
summary: "macOS app log redaction, opt-in diagnostics files, and native OSLog privacy flags"
read_when:
  - Capturing macOS logs or investigating private data logging
  - Debugging voice wake/session lifecycle issues
title: "macOS logging"
---

## Rolling diagnostics file log (Debug pane)

The macOS app writes to unified logging. It can also write a local log file:

- Enable: **Debug pane -> Logs -> App logging -> "Write rolling diagnostics log (JSONL)"** (off by default).
- Verbosity: **Debug pane -> Logs -> App logging -> Verbosity**. Changes apply immediately.
- Location: `~/Library/Logs/OpenClaw/diagnostics.jsonl`. It rotates at 5 MB and keeps 5 backups (`.1` to `.5`).
- Clear: **Debug pane -> Logs -> App logging -> "Clear"** deletes the file and all backups.

The file can contain sensitive data. Turn it off after debugging, and review the file and its backups before sharing.

## Export unified logs as JSON

From a source checkout, run `./scripts/clawlog.sh --json` to print recent log events as one JSON array. Add `--output logs.json` to write a file instead. The default is the last 50 records; use `--lines <n>` or `--all` to change that. `--json` cannot be combined with `--follow` or `--list-categories`.

## App logger redaction

The app replaces values marked private with `<private>` or a hash before logging. Hashes change when the app restarts. Other values and metadata are not redacted, so do not assume a log is safe to share. No macOS setting can restore the values the app removed.

## Unified logging private data on macOS

Some shared components log through native OSLog, where macOS hides private values. A subsystem plist can reveal those values for new events. See [macOS logging privacy shenanigans](https://steipete.me/posts/2025/logging-privacy-shenanigans).

## Enable for OpenClaw (`ai.openclaw`)

Use this only when you need private values from **native OSLog** events. If `ai.openclaw.plist` already exists, save a copy first so you can restore it:

```bash
cat <<'EOF' >/tmp/ai.openclaw.plist
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>DEFAULT-OPTIONS</key>
    <dict>
        <key>Enable-Private-Data</key>
        <true/>
    </dict>
</dict>
</plist>
EOF
sudo install -m 644 -o root -g wheel /tmp/ai.openclaw.plist /Library/Preferences/Logging/Subsystems/ai.openclaw.plist
```

Enable this before you reproduce the issue; it does not affect earlier entries. Inspect the output with `./scripts/clawlog.sh --category WebChat --last 5m` (`--last`/`-l` sets the time range, default `5m`; `--category`/`-c` filters by category).

## Disable after debugging

- Remove the plist: `sudo rm /Library/Preferences/Logging/Subsystems/ai.openclaw.plist`, or restore the version you saved.
- While enabled, native events can expose phone numbers and message bodies. Removing the plist does not erase data already captured.
- Turn off the rolling diagnostics file separately if you enabled it.

## Related

- [macOS app](/platforms/macos)
- [Gateway logging](/gateway/logging)
