import { Command } from "commander";
import { registerQaLabCli } from "../extensions/qa-lab/cli.ts";

const program = new Command();
registerQaLabCli(program);
await program.parseAsync(["node", "openclaw", "qa", ...process.argv.slice(2)]);
