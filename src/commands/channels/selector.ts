import { throwExpectedCliError } from "../../cli/expected-cli-error.js";

// Only omission selects the default account or infers the channel. Blank input often
// comes from an unset shell variable and must fail before channel operations run.
function parseNonBlankSelector(value: string | undefined, flag: string): string | undefined {
  if (value !== undefined && !value.trim()) {
    throwExpectedCliError(`${flag} must not be blank`);
  }
  return value;
}

export const parseAccountSelector = (account: string | undefined) =>
  parseNonBlankSelector(account, "--account");

export const parseChannelSelector = (channel: string | undefined) =>
  parseNonBlankSelector(channel, "--channel");
