import net from "node:net";

const socketPath = process.argv[2];
const token = process.env.OPENCLAW_TOOLS_BRIDGE_TOKEN;
if (!socketPath || !token) {
  process.stderr.write("openclaw tools bridge: missing socket or token\n");
  process.exit(1);
}

const socket = net.connect(socketPath, () => {
  socket.write(`${token}\n`);
  process.stdin.pipe(socket);
});
socket.pipe(process.stdout);
socket.on("error", (error) => {
  process.stderr.write(`openclaw tools bridge: ${error.message}\n`);
  process.exitCode = 1;
});
socket.on("close", () => {
  process.stdin.destroy();
  process.stdout.end(() => process.exit());
});
process.stdin.on("end", () => socket.end());
