# Connect Google Antigravity to OpenClaw

Install the [Antigravity CLI](https://antigravity.google/docs/cli/getting-started) on the computer running the Gateway. Personal setup requires version 1.5.27 or later on every platform. Make `agy` available to the Gateway account. OpenClaw also checks the CLI's default user installation directory.

1. In the Control UI, open **Models**. Choose **Google Antigravity (personal)** for the agent.
2. Follow the Google link and enter its one-time code.
3. If Google asks for verification, complete it with the same account. Select **Test model and finish** to verify the model and save the connection.
4. Open a chat using the Antigravity model and runtime. Send a short message to confirm the connection.

Antigravity owns sign-in and model discovery. OpenClaw gives each connection a private native profile. Your general CLI credentials and other agents' credentials stay separate from that profile.

If you connected through **Models → Installed agents**, keep using your `acp-antigravity` models with the CLI sign-in. A connection set up through this guide uses `antigravity-native`.

On macOS, Antigravity stores new personal sign-ins in their private enrollment directories.

## Session permissions

New Antigravity chats use **Ask me** by default. **Read only** permits workspace reads. **Ask me** permits workspace edits and uses the Gateway's standard command approval policy. **Auto-review** uses OpenClaw's standard command reviewer.

An administrator can select **Full access** for a chat with an explicit Antigravity model and runtime. The Gateway's file tools can reach files available to the Gateway account. Commands can use the network when the effective execution policy permits it.

If you used an earlier Linux service build, reconnect in **Models** to create a Gateway-owned profile. A chat bound to the old profile needs a new chat for the new enrollment. The earlier offline worker approval covers the earlier deployment. Select **Full access** as an administrator to allow Gateway host tools in the new chat.

## Using a chat

When tool policy permits delegation, Antigravity can start a child and yield the parent turn. A child using the same enrollment waits for the parent to release it. The parent resumes when the child's result arrives. Use another runtime or enrollment if the parent needs results while it is still running.

The chat's effort choices come from the enrolled account and model. **Default** uses the selected model variant unless the agent sets an effort. For Side chat, select a separate model or set the agent's utility model.

OpenClaw keeps chat history when a native tool profile change, compaction, or rewind requires a fresh Antigravity conversation. The next turn carries the retained history as context. Compatible follow-ups reuse the native conversation after recovery succeeds. An interrupted recovery carries the history again on the next turn.

After a Gateway restart interrupts a managed Antigravity turn, choose **Resume** in the affected chat. Check the result of any tool whose status is uncertain before trying it again.
