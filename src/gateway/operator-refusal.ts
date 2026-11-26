// Public automation notifications must not expose the stored account from the receipt.
export const automationAccountUnrecordedRefusalText =
  "I did not start this request. It has no recorded inference account, so OpenClaw refused the selected credentials. " +
  "Select an authorized stored account with `openclaw automations edit <jobId> --model <provider/model>@<account>`, or use a configured provider key. " +
  "For eligible host-managed accounts, `openclaw doctor --fix` can record the account.";
