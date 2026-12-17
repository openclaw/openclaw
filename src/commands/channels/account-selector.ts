import { throwExpectedCliError } from "../../cli/expected-cli-error.js";

export function parseAccountSelector(account: string | undefined): string | undefined {
  if (account !== undefined && !account.trim()) {
    throwExpectedCliError("--account must not be blank");
  }
  return account;
}
