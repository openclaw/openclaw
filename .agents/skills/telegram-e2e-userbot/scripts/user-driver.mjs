import { runTelegramUserCommand } from "./telegram-user-command.mjs";

process.umask(0o077);
delete process.env.DEBUG;
try {
  const result = await runTelegramUserCommand(process.argv.slice(2));
  if (result !== undefined) {
    console.log(JSON.stringify(result));
    if (result.ok === false || result.actionError || result.recordingComplete === false) {
      process.exitCode = 1;
    }
  }
} catch (error) {
  // Syntax errors may quote a private config fragment. TDLib's 406 responses
  // also cannot be shown to the operator.
  console.error(
    error instanceof SyntaxError || error.code === 406
      ? "Unable to load the leased Telegram user"
      : error.message,
  );
  process.exitCode = 1;
}
