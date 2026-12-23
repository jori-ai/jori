// tools-mcp/modules/wechat.mjs — WeChat through the wechat-channel runner (bin/wechat).
// Served by agent/tools-mcp/index.mjs (loadExtTools), only on a Mac that has WeChat.
import { existsSync } from "node:fs";

export const after = "whatsapp_send";

export function tools({ BIN, run }) {
  if (process.platform !== "darwin" || !existsSync("/Applications/WeChat.app")) return [];
  const cli = (args, opts) => run("node", [`${BIN}/wechat`, ...args], opts);
  const limit = { type: "number", description: "Max messages (default 20)" };
  const more = (a) => (a.limit ? ["--limit", String(a.limit)] : []);
  return [
    {
      name: "wechat_chats",
      description: "List WeChat chats with logged messages, newest first. The log holds one-line previews since the channel started, not the full history.",
      schema: { type: "object", properties: {} },
      run: () => cli(["chats"]),
    },
    {
      name: "wechat_read",
      description: "Read a WeChat chat's logged messages by chat name. Previews only: long messages are cut, fast ones can be missed, and \"Me (probably)\" is inferred.",
      schema: { type: "object", properties: { contact: { type: "string", description: "Chat name as shown in WeChat" }, limit }, required: ["contact"] },
      run: (a) => cli(["read", a.contact, ...more(a)]),
    },
    {
      name: "wechat_search",
      description: "Search logged WeChat messages across all chats",
      schema: { type: "object", properties: { query: { type: "string" }, limit }, required: ["query"] },
      run: (a) => cli(["search", a.query, ...more(a)]),
    },
    {
      name: "wechat_send",
      description: "Send a WeChat message. REQUIRES APPROVAL of the exact recipient and text: this sends a real message as the user. One paragraph, up to 240 characters, to a chat visible in WeChat's list. Takes about 20 seconds. If the answer says UNCONFIRMED, never send again: tell the user to look in WeChat.",
      schema: { type: "object", properties: { contact: { type: "string", description: "Chat name as shown in WeChat" }, message: { type: "string" } }, required: ["contact", "message"] },
      run: (a) => cli(["send", a.contact, a.message], { timeout: 120000 }),
    },
  ];
}
