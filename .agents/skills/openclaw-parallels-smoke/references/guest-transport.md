# macOS and Windows guest transport

## macOS and Windows guest-command transport

The macOS and Windows smoke and same-guest update lanes route guest commands through
`scripts/e2e/parallels/parallels-exec.ts` with the lane's Node runtime. The verified
SDK route builds a small C++ client using the existing Xcode command-line toolchain
(`xcrun clang++`) and reuses its source-keyed executable under the Parallels artifact
root. Python and separately installed SDK headers are not required. On verified
Parallels 27.0.0 (58628) and 27.0.2 (58673) Apple-silicon installations for macOS guests,
and 27.1.0 (58756) for Windows guests, the
client retains SDK login-job handles through result extraction, avoiding the
host CLI's intermittent `PrlJob_GetRetCode: Invalid argument` failure. This error
is not proof that the guest needs reinstallation or another Tools update.

Selection checks the actual `prlctl` on PATH and the installed CLI digest before
execution or compilation. The host supervisor bounds that check and charges it to
the same monotonic budget as compilation and guest execution. Cached clients pass
an SDK-free executable check before use. Smoke/update callers run other binaries directly through
their existing host supervisor; a build or SDK failure never retries
through another transport. Root/current-user choice, raw shell-argument joining,
stdin, stdout/stderr, and guest exit status are preserved. Windows calls pass `--windows`
to keep the program separate from its raw arguments; POSIX calls retain shell joining.
Callers still own shell quoting. Bare UUIDs use the CLI's braced lookup form; when that UUID is absent,
the client checks the original literal VM name once before any guest execution.
Other lookup failures are terminal. Snapshot/start/stop/input/capture and
Linux execution are unchanged.

For an already-owned, running macOS guest, the same transport can be checked directly:

```bash
node scripts/e2e/parallels/parallels-exec.ts --timeout-ms 30000 -- exec "<owned-macos-vm>" --current-user /bin/echo ready
```

On an unqualified installation, the standalone command delegates to a supervised
`prlctl` child with inherited stdio and preserved exit/signal status. The standalone
wrapper now remains as a supervisor with a distinct PID from `prlctl`. Normal
smoke/update callers run that vendor command directly. The native SDK child stays
in the host supervisor's process group; the wrapper joins it before exiting.
The standalone Node supervisor reports vendor `SIGPIPE` termination as numeric
status 141, rather than terminating with that signal. HUP/INT/TERM remain forwarded.
Normal direct vendor execution preserves its signal result.
The standalone supervisor also requires its vendor process group to settle:
a custom vendor that exits successfully while leaving a background helper can
instead report cleanup failure (125). Normal direct callers retain their existing
host-supervisor behavior.

Callers that omit a host timeout retain the existing unbounded transport-admission
and vendor behavior; the SDK route retains its default 30-minute deadline.

Keep the outer host timeout for complete lanes; the SDK wait deadline is not proof
of guest-process termination. This is a bounded workaround, not a supported public
SDK integration. Revalidate ABI and live command/stdio/cleanup behavior before
adding an installed-binary digest; remove the workaround after a vendor-fixed CLI
is verified. Restore the original snapshot and stop the guest after ad-hoc proof.
