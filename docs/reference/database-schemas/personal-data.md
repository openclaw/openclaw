---
summary: "Where personal GitHub connections, personal model accounts, Apple companion journals, and native chat drafts live"
read_when:
  - "Checking where per-person credentials and selections are stored"
  - "Finding out what Forget, disconnect, and downgrades delete"
  - "Checking how the iOS or macOS chat composer keeps unsent drafts"
title: "Per-person and companion storage"
---

## Personal GitHub connections and publication

Your personal GitHub connection is stored in the shared database under your profile. Credentials for the GitHub CLI are in `credentials/github/personal/<opaque-profile-id>`. Publication records contain no tokens.

- **Disconnect** removes the usable local credentials.
- **Profile merges** keep the target profile's connection. The source's connection moves only when the target has none. If an older build merged the profiles, you may need to reconnect.
- **After a Gateway restart**, confirm an unfinished personal publication again as the same person.
- **Archive or reset** keeps publication records but stops unfinished work. Deleting the session removes them. Neither undoes a GitHub commit or pull request.

See the [GitHub connections guide](/concepts/user-model#github-connections).

## Personal model accounts

Personal model accounts are stored in the shared database under your profile. Each account keeps its own credential and usage. OpenClaw uses only the account you select, and never adds it to the shared account pool.

Unlinking keeps the credential for sessions already pinned to that account. A profile merge keeps the target's selections. If an older build merged the profiles, you may need to reconnect the account.

See [Per-person model accounts](/concepts/multi-user#per-person-model-accounts) for connection, billing, and unlinking.

## Apple companion delivery journals

Watch chat is stored in the iPhone and Watch apps, not in the Gateway database.
`openclaw doctor` does not migrate it. Open the updated iPhone and Watch apps to
upgrade it. See [Watch voice and chat](/platforms/ios#apple-watch-voice-and-chat)
for delivery statuses and recovery.

- **Older unsent messages** become **Needs review** after the upgrade. OpenClaw does
  not send them automatically.
- **New commands and replies** expire after 48 hours. Dismiss hides a finished card.
  You cannot discard an active delivery.
- **A 90-second speech timeout** does not cancel the remote run.
- **Uncertain delivery** is reported. OpenClaw does not send the message again, to
  avoid a duplicate.
- **Forget** removes the phone's delivery records for that Gateway. A late message
  from the old pairing cannot start new work.
- **A full onboarding reset** clears all of this data.

These records survive an app restart, but may not survive a sudden power loss. Do
not reset `client-state.sqlite` to downgrade: it also holds your other app data,
including drafts.

## Native chat composer drafts

The iOS and macOS chat composer saves each session's unsent text and attachments in
the app's `client-state.sqlite`, so a draft survives a restart or crash.

- Text saves after a short pause, when the iOS app moves to the background, and when
  the macOS app quits.
- If an attachment cannot be saved, the chat does not switch until you save, send, or
  remove it.
- Sending clears the draft. If two windows edit the same draft, the last save wins.
- One draft holds up to 40 MB of attachments. All drafts on a Gateway share 50 MB.
  Above that, OpenClaw removes attachments, never text, from the least recently
  updated drafts.
- Drafts do not expire. **Forget** deletes all drafts for that Gateway.

The Share extension and the Watch do not use these drafts.

Android keeps unsent text in its existing `client-state.db`, with the current limit
of 16 chats and a 64K-character checkpoint. Attachments are not included. Text
survives app restarts and in-place updates after it has been saved by a version
with this support. Text already discarded by an older app cannot be recovered.
Surviving Android saved task state is imported on first use.

Sending clears only the accepted text; words typed afterward stay. Deleting a
chat clears its text, and forgetting a Gateway or signing out clears the drafts
belonging to that connection. Other chats and accounts are unchanged.

## Apple OpenClaw ID node enrollment

Apple apps keep OpenClaw ID node enrollments in
`~/Library/Application Support/OpenClaw/node-enrollment.sqlite` on macOS, and inside
the app's sandbox on iOS. The database contains no client or operator credentials.

Each enrollment has its own private key in the device's Keychain. It does not sync
to other devices. Trust records do not expire: only a new enrollment replaces them.
