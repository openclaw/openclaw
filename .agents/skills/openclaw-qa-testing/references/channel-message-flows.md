# Channel message flows

From the repository root, run the shared draft/final scenario through QA Channel:

```bash
OPENCLAW_BUILD_PRIVATE_QA=1 node scripts/run-node.mjs qa suite \
  --provider-mode mock-openai \
  --scenario channel-message-flows \
  --channel-driver qa-channel
```

Run the same YAML through the real Telegram plugin against Crabline's local
provider server:

```bash
OPENCLAW_BUILD_PRIVATE_QA=1 node scripts/run-node.mjs qa suite \
  --provider-mode mock-openai \
  --scenario channel-message-flows \
  --channel-driver crabline \
  --channel telegram
```

Check the [scenario](../../../../qa/scenarios/channels/channel-message-flows.yaml)
for the expected marker, coverage and source files. A pass requires at least
one preview followed by one settled final answer containing that marker.
Record the driver with the result. QA Channel alone cannot prove Telegram
plugin delivery. Crabline exercises the plugin against a local server.
