---
summary: "Remove FaceTime native artifacts and restore standard Mac security policy"
read_when:
  - You are uninstalling the experimental FaceTime plugin
  - Helper injection or the paired audio driver needs recovery
title: "FaceTime recovery and removal"
---

Remove the FaceTime plugin's driver and helper, then restore the Mac's standard
security settings. OpenClaw never changes SIP automatically.

## Remove driver and helper artifacts

End any active call, then run:

```bash
openclaw gateway call facetime.uninstall --json
openclaw plugins disable facetime
```

The uninstall removes the audio driver, the helper, and its key.

Quit and reopen FaceTime. If you used an earlier version with Phone, quit and
reopen Phone too. If an app will not quit, stop it from Activity Monitor.

Verify that `OpenClaw-Mic` and `OpenClaw-Feed` no longer appear:

```bash
system_profiler SPAudioDataType
```

## Restore SIP debugging restrictions

If you previously accepted the private-helper tradeoff and disabled debugging
restrictions, restore standard SIP from macOS Recovery:

1. Shut down the Mac.
2. Hold the power button until startup options appear.
3. Choose **Options**, authenticate, and open Terminal from Utilities.
4. Run `csrutil enable`.
5. Reboot and verify with `csrutil status`.

Do not modify SIP merely to diagnose a driver or configuration problem.

## Recover a failed driver update

If a driver update fails, the previous driver is restored. If status remains
`invalid` or `outdated`, rerun `facetime.updateDriver` from an interactive admin
session and inspect its exact error. Never copy an unverified driver into
`/Library/Audio/Plug-Ins/HAL` manually.

The installer accepts only an Apple-signed Xcode at `/Applications/Xcode.app` that is
owned by root and has no group- or world-writable content. If the check fails,
reinstall Xcode from Apple into `/Applications`. If the error names a writable path,
an administrator must remove group and world write access from it, including
`/Applications` itself.
