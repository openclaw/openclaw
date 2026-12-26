---
summary: "Disable SIP and library validation, inject the imsg helper, and verify the private API bridge"
read_when:
  - Enabling iMessage reactions, edits, effects, polls, or group actions
  - Deciding whether to disable System Integrity Protection
  - Debugging a failed imsg launch
title: "Enabling the imsg private API"
sidebarTitle: "Private API"
---

Private API mode unlocks the native iMessage actions. It needs SIP off, library validation relaxed, and a successful helper injection.

## Enabling the imsg private API

- **Basic mode** (default): send and receive text and media, read history, and list chats. It needs only the standard [macOS permissions](/channels/imessage/setup#requirements-and-permissions-macos).
- **Private API mode**: `imsg` injects a helper into `Messages.app`. This adds `react`, `edit`, `unsend`, `reply` (threaded), `sendWithEffect`, `poll`, `poll-vote`, `renameGroup`, `setGroupIcon`, `addParticipant`, `removeParticipant`, `leaveGroup`, typing indicators, and read receipts.

<Warning>
**Disabling SIP is a real security tradeoff.** SIP protects macOS from modified system code, and turning it off affects the whole Mac. **On Apple Silicon it also stops iOS apps from installing and running.**

Prefer a dedicated Mac over your primary personal Mac. If you cannot turn SIP off, use basic mode.
</Warning>

### Setup

1. **Install (or upgrade) `imsg`** on the Mac that runs Messages.app:

   ```bash
   brew install steipete/tap/imsg
   brew update && brew upgrade imsg
   imsg --version
   imsg status --json
   ```

2. **Disable System Integrity Protection:**
   - **macOS 10.13-10.15 (High Sierra-Catalina):** disable Library Validation via Terminal, reboot to Recovery Mode, run `csrutil disable`, restart.
   - **macOS 11+ (Big Sur and later), Intel:** Recovery Mode (or Internet Recovery), `csrutil disable`, restart.
   - **macOS 11+, Apple Silicon:** power-button startup sequence to enter Recovery; on recent macOS versions hold the **Left Shift** key when you click Continue, then `csrutil disable`. Virtual-machine setups follow a separate flow, so take a VM snapshot first.

   **On macOS 11 and later, also disable library validation** and reboot:

   ```bash
   sudo defaults write /Library/Preferences/com.apple.security.libraryvalidation.plist DisableLibraryValidation -bool true
   ```

   Without this step, `imsg launch` fails with one of these errors even when SIP is off:
   - `Library Validation failed: ... platform binary, but mapped file is not`
   - `Failed to launch: Timeout waiting for Messages.app to initialize` (macOS 26)

   No boot-args are required on macOS 26.0 through 26.5.x.

3. **Inject the helper.** With SIP disabled and Messages.app signed in:

   ```bash
   imsg launch
   ```

   It refuses to run while SIP is still enabled. `imsg status --json` then reports `advanced_features: true`.

   If it stops working after a macOS upgrade, check both settings from step 2. If they are correct, report the `imsg status --json` and `imsg launch` output to the `imsg` project. Do not weaken more security settings.

4. **Verify the bridge from OpenClaw:**

   ```bash
   openclaw channels status --probe
   ```

   The iMessage entry should report `works`. `imsg status --json | jq '{rpc_methods, selectors}'` shows what your macOS build supports. Creating polls needs `selectors.pollPayloadMessage`; voting needs `selectors.pollVoteMessage` and the `poll.vote` RPC method.

If an action fails with "iMessage `<action>` requires the imsg private API bridge" while the status says `works`, run `imsg launch` again. Restarting Messages.app or updating macOS removes the helper.

If a slow SSH connection makes checks time out, raise `channels.imessage.probeTimeoutMs` (milliseconds, default `10000`), or set it per account under `channels.imessage.accounts.<id>`. `openclaw channels status --probe` uses its own `--timeout <ms>` (default `60000`) instead.

### When SIP stays enabled

iMessage works in basic mode, and OpenClaw hides the private API actions from the agent. To get them without changing your main Mac, use a separate Mac with SIP off. See [deployment patterns](/channels/imessage/deployment#deployment-patterns).
