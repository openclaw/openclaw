import { Command } from "commander";
import { registerQaLabCli } from "../extensions/qa-lab/cli.ts";
import { prepareProtocolValidators } from "./prepare-protocol-validators.mjs";

prepareProtocolValidators("available");

const program = new Command();
registerQaLabCli(program);
await program.parseAsync(["node", "openclaw", "qa", ...process.argv.slice(2)]);
