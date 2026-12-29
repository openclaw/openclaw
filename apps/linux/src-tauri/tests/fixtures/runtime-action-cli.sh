#!/bin/sh
case "$0" in
  */tools/node/bin/node) root=${0%/tools/node/bin/node} ;;
  */bin/openclaw) root=${0%/bin/openclaw} ;;
  */operator-cli) root=${0%/operator-cli} ;;
  */bun|*/second-bun|*/third-bun|*/aot-openclaw|*/aot-next-openclaw) root=${0%/*} ;;
  *) printf 'unexpected fixture launcher\n' >&2; exit 8 ;;
esac
printf '%s\n' "$0" >> "$root/executables"
case "$*" in
  *--version*) printf 'OpenClaw 2026.10.1\n' ;;
  *'setup --terminal-path '*)
    if test -f "$root/path-reject"; then printf 'terminal fixture refusal\n' >&2; exit 1; fi
    printf '%s' "$PATH" > "$root/terminal-path"
    printf 'CLI available in new terminals.\n' ;;
  *'setup --baseline --json'*)
    printf 'setup\n' >> "$root/setup-calls"
    if test -f "$root/setup-reject"; then printf 'baseline setup failed\n' >&2; exit 1; fi
    if test -f "$root/setup-state.json"; then /bin/cp "$root/setup-state.json" "$root/state.json"; fi
    printf '{"ok":true}\n' ;;
  *'gateway status'*)
    if test -f "$root/probe-case"; then
      printf '%s\n' "$*" >> "$root/status-args"
      case "$*" in
        *' --no-probe') ;;
        *)
          case "$(/bin/cat "$root/probe-case")" in
            stderr) printf 'fixture probe diagnostic\n' >&2; exit 1 ;;
            stall)
              printf '%s\n' "$$" > "$root/probe.pid"
              printf 'fixture probe diagnostic\n' >&2
              exec /bin/sleep 3 ;;
          esac ;;
      esac
    fi
    /bin/cat "$root/state.json"
    if test -f "$root/next.json"; then /bin/mv "$root/next.json" "$root/state.json"; fi ;;
  *'gateway install'*)
    printf 'install\n' >> "$root/calls"
    printf '%s\n' "$@" > "$root/args"
    if test -f "$root/reject"; then printf 'changed pin or definition\n' >&2; exit 1; fi
    if test -f "$root/install-refusal"; then /bin/cat "$root/install-refusal"; exit 1; fi
    /bin/cp "$root/healthy.json" "$root/state.json"
    if test -f "$root/replacement-launcher"; then
      replacement=$(mktemp "$root/launcher.XXXXXX") || exit 1
      if ! /bin/cp "$root/replacement-launcher" "$replacement" ||
        ! chmod 700 "$replacement" || ! /bin/mv -f "$replacement" "$root/bin/openclaw"; then
        /bin/rm -f "$replacement"
        exit 1
      fi
    fi
    printf '{"ok":true}\n' ;;
  *) printf 'unexpected command\n' >&2; exit 8 ;;
esac
