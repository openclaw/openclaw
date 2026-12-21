import { Command } from "commander";
import { registerQaLabCli } from "../extensions/qa-lab/cli.ts";
import { prepareProtocolValidators } from "./prepare-protocol-validators.mjs";

prepareProtocolValidators("available");

const program = new Command();
const dockerCandidateManifestPath = process.env.OPENCLAW_QA_DOCKER_CANDIDATE_MANIFEST;
delete process.env.OPENCLAW_QA_DOCKER_CANDIDATE_MANIFEST;
registerQaLabCli(program, { dockerCandidateManifestPath });
await program.parseAsync(["node", "openclaw", "qa", ...process.argv.slice(2)]);
