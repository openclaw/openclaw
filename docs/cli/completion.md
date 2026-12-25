---
summary: "CLI reference for `openclaw completion` (generate/install shell completion scripts)"
read_when:
  - You want shell completions for zsh/bash/fish/PowerShell
  - You need to cache completion scripts under OpenClaw state
title: "Completion"
---

# `openclaw completion`

Set up tab completion for the `openclaw` command.

## Usage

```bash
openclaw completion --write-state --install  # create the scripts and install completion
openclaw completion                          # print the script for your shell
openclaw completion --shell fish             # print the fish script
openclaw completion --write-state            # create the scripts for all shells
openclaw completion --shell bash --write-state
```

## Options

| Flag                  | Description                                                                                                                    |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `-s, --shell <shell>` | `zsh`, `bash`, `powershell`, or `fish`. Default: your `$SHELL`, otherwise PowerShell on Windows and zsh elsewhere.             |
| `-i, --install`       | Load the saved script from your shell profile.                                                                                 |
| `--write-state`       | Save the scripts in `$OPENCLAW_STATE_DIR/completions` (default `~/.openclaw/completions`). With `--shell`, save only that one. |
| `-y, --yes`           | Do not ask for confirmation.                                                                                                   |

## Install flow

`--install` needs the saved script. If it is missing, the command tells you to run `openclaw completion --write-state`.

The install adds a `# OpenClaw Completion` block to your shell profile and replaces older OpenClaw lines. If you already load the saved script yourself, for example from your dotfiles, that line is left alone. Restart your shell afterward.

| Shell      | Profile                                                                                                                                                                                                                    |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| bash       | `~/.bashrc`, or `~/.bash_profile` when `~/.bashrc` is missing                                                                                                                                                              |
| fish       | `~/.config/fish/config.fish`                                                                                                                                                                                               |
| powershell | `~/.config/powershell/Microsoft.PowerShell_profile.ps1`, under `$XDG_CONFIG_HOME` if set. On Windows: `Documents/PowerShell/Microsoft.PowerShell_profile.ps1`, or `Documents/WindowsPowerShell/...` for Windows PowerShell |
| zsh        | `$ZDOTDIR/.zshrc`, or `~/.zshrc` when `ZDOTDIR` is not set                                                                                                                                                                 |

## Permission failures

If Doctor or onboarding cannot change your shell profile, setup continues. The warning gives a command that turns completion on for the current shell only.

To install it permanently, fix the permission or read-only error, then run `openclaw completion --install` again. You need write access to the profile and its folder.

## Keep it up to date

`openclaw update` refreshes completion for core commands. To include plugin commands, run `openclaw completion --write-state` after you update or install a plugin. If your config is invalid, only core commands are included; fix it and run the command again.

`openclaw doctor` can repair missing or outdated completion.

## Related

- [CLI reference](/cli)
