// Hand the *final* chat answer back to the primary subscriber. It owns the
// pending ack, conversation, speak gate and notifications. No second subscriber.
import net from "node:net";
import fs from "node:fs";
import path from "node:path";

export function listenForReplies(socketPath, reply) {
  const server = net.createServer(socket => {
    let line = "";
    socket.setEncoding("utf8");
    socket.setTimeout(120000, () => socket.destroy());
    socket.on("error", () => {});
    socket.on("data", chunk => {
      line += chunk;
      if (line.length > 1024 * 1024) return socket.destroy();
      if (!line.endsWith("\n")) return;
      socket.pause();
      Promise.resolve().then(() => reply(JSON.parse(line))).then(
        result => socket.end(result?.content && !result.isError ? "ok" : "failed"),
        () => socket.end("failed"));
    });
  });
  server.on("error", err => console.error("[phone-channel] fallback socket", err.code));
  const dir = fs.statSync(path.dirname(socketPath));
  if (dir.uid !== process.getuid() || (dir.mode & 0o077)) throw Error("Private socket directory required");
  server.listen(socketPath);
  return server;
}

export function deliverReply(socketPath, message, signal) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: socketPath, signal });
    socket.setTimeout(120000, () => socket.destroy(Error("Reply timeout")));
    socket.on("error", reject);
    socket.on("connect", () => socket.write(JSON.stringify(message) + "\n"));
    let response = "";
    socket.on("data", data => response += data);
    socket.on("close", () => response === "ok" ? resolve() : reject(Error("Reply unavailable")));
  });
}
