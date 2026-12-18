import { expect, it } from "vitest";
import { connectIrcClient } from "./client.js";
import { onIrcTestLine, startIrcTestServer } from "./irc-server.test-support.js";

it("recovers with a fallback nick on 437 during registration and ignores channel 437", async () => {
  const nicks: string[] = [];
  const server = await startIrcTestServer((socket) => {
    onIrcTestLine(socket, (line) => {
      if (!line.startsWith("NICK ")) {
        return;
      }
      const nick = line.slice(5);
      nicks.push(nick);
      if (nick === "bot") {
        socket.write(":server 437 * bot :Nick/channel is temporarily unavailable\r\n");
      } else {
        socket.write(`:server 437 ${nick} #ops :Channel is temporarily unavailable\r\n`);
        socket.write(`:server 001 ${nick} :welcome\r\n`);
      }
    });
  });
  try {
    const client = await connectIrcClient({
      host: "127.0.0.1",
      port: server.port,
      tls: false,
      nick: "bot",
      username: "bot",
      realname: "Bot",
      connectTimeoutMs: 2_000,
    });
    expect(nicks).toEqual(["bot", "bot_"]);
    expect(client.nick).toBe("bot_");
    client.quit();
  } finally {
    await server.close();
  }
});
