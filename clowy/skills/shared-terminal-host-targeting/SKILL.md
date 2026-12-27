---
name: shared-terminal-host-targeting
description: When the user asks to open or switch the shared Control UI terminal to a specific host, select the attached terminal, SSH to that host, verify identity, and present it accurately.
---

# Shared terminal host targeting

1. For a read-only query on a registered host, check available node tools and target the named connected node directly instead of switching a shared terminal; verify host identity and tool availability first. Call openclaw__terminal with action="list" before sending input, because only operator-opened shared terminals can be targeted. Select the actually attached session; never assume a session id or that the newest session is visible.
2. Read that session first with action="read" and identify the current host, because a shared Control UI terminal normally starts on the Gateway host. Do not describe terminal_show as switching hosts; it only presents/docks the terminal pane.
3. Send an explicit SSH command to the requested host through that selected session, e.g. ssh -tt -o ConnectTimeout=5 ollama-node for wanted from Clowy2brain. Then run hostname; id -un and read the session output to verify the remote identity before claiming the switch worked.
4. Use openclaw__screen(action="terminal_show",dock="right") only to show the shared pane. After presentation, read the same attached terminal session again and report the verified hostname and user. Distinguish an SSH shell from the host's physical desktop; SSH does not display BIOS or GUI controls.
5. If no attached shared terminal exists, ask the user to open the Terminal panel; do not create an invisible shell and claim the user can see it. If the attached session cannot be identified, stop and report that exact blocker rather than sending input to another terminal.
6. For a sudo prompt, send sudo -v and have the user enter credentials only in the visible terminal; never request or echo the password in chat. After the user confirms, verify privilege with sudo -n true and confirm its zero exit status before privileged work. For large root-owned scripts, stage the payload as one base64 line with `printf '%s' '<base64>' | base64 -d | sudo tee /tmp/script.new >/dev/null` instead of a multiline heredoc, then run `sudo bash -n /tmp/script.new` and inspect its contents and mode before installing it, so terminal paste cannot blur the payload/command boundary.

Keep the terminal on the explicitly requested host, make only the requested changes, and verify the resulting host state from that same session.
