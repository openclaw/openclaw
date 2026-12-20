import { throwExpectedCliError } from "../../cli/expected-cli-error.js";

export function parseChannelSelector(channel: string | undefined): string | undefined {
  if (channel !== undefined && !channel.trim()) {
    throwExpectedCliError("--channel must not be blank");
  }
  return channel;
}
