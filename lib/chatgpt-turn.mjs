// One ephemeral, headless Codex app-server thread. No ports, API keys, stored
// transcript, inherited Codex profile or second phone-channel subscriber.
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { spawn, execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { agentEnv } from "./agent-env.cjs";
import { toolsPath, REPO_ROOT } from "./root.cjs";
import router from "./subscription-router.cjs";

import { extraTools, independentReview, runComedy, comedy, reviewer } from "./fallback-tools.mjs";

const jobSchema = { type:"object", additionalProperties:false,
  properties:{outcome:{type:"string",enum:["completed","silent","blocked","partial"]},answer:{type:"string"}},
  required:["outcome","answer"] };

export function jobResult(answer, {source, start, root=REPO_ROOT}) {
  let r;
  try { r = JSON.parse(answer); } catch {}
  const valid = typeof r?.answer==="string" && jobSchema.properties.outcome.enum.includes(r.outcome);
  let outcome = valid ? r.outcome : "unverified";
  let result = valid ? r.answer.trim() : "";
  // A successful deep pass writes both records even when it ends silently.
  if (source === "dream-deep") {
    let verified = false;
    try {
      const state = JSON.parse(fs.readFileSync(path.join(root,"data/dream-deep-state.json"),"utf8"));
      const log = fs.statSync(path.join(root,"data/dream-deep-log.jsonl"));
      verified = Date.parse(state.last_run_at) >= start && log.mtimeMs >= start && log.size > 0;
    } catch {}
    if (!verified) outcome = "unverified";
    else if (!answer.trim()) outcome = "silent";
  }
  if (outcome === "completed" && !result) outcome = "unverified";
  const failed = !["completed","silent"].includes(outcome);
  return { outcome, result: result || (failed ? "Job completion could not be verified." : ""),
    is_error: failed, subtype: failed ? "error_during_execution" : "success" };
}

const bash = {
  type: "function", name: "jori_bash",
  description: "Run a Bash command through the installation's normal secret, help, Git and Gmail-draft safeguards. Use for Jori CLIs and file work.",
  inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"], additionalProperties: false },
};

export async function guardedCommand(command, { cwd, env, signal }) {
  if (!command || typeof command !== "string") throw Error("Missing command");
  const input = JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd });
  for (const name of ["secrets-guard", "help-guard", "rollback-guard", "gmail-draft-guard"]) {
    const file = toolsPath("bin", name);
    if ((name === "help-guard" || name === "gmail-draft-guard") && !fs.existsSync(file)) continue;
    execFileSync(process.execPath, [file], { input, cwd, env, timeout: 60000, stdio: "pipe" });
  }
  try {
    const { stdout, stderr } = await promisify(execFile)("/bin/bash", ["-c", command], {
      cwd, env, signal, timeout: 180000, maxBuffer: 4 * 1024 * 1024,
    });
    return (stdout + stderr).slice(-64000) || "Exit 0";
  } catch (e) {
    return ("Exit " + e.code + "\n" + (e.stdout || "") + (e.stderr || "")).slice(-64000);
  }
}

function environment(parent) {
  const { env } = agentEnv("model-calls", { parentEnv: parent, force: true });
  for (const k of Object.keys(env)) {
    if (["OPENAI_", "CODEX_", "CLAUDE_", "ANTHROPIC_"].some(prefix => k.startsWith(prefix))) delete env[k];
  }
  delete env.JORI_DISPATCH_URL;
  delete env.JORI_PHONE_PRIMARY;
  delete env.JORI_REPLY_SOCKET;
  env.JORI_HOME ||= REPO_ROOT;
  return env;
}

// Only local stdio servers already assigned to this role. A partial deny
// removes the whole server. Never forward the phone subscriber or its env.
export function servers(configs, deny, env, grants = []) {
  const result = {};
  const expand = s => String(s).replace(/\$\{([A-Z0-9_]+)\}/g, (_, k) => env[k] ?? ""); // lang-regex-ok: env interpolation
  for (const source of configs) {
    const config = JSON.parse(source.trim().startsWith("{") ? source : fs.readFileSync(source, "utf8"));
    for (const [name, spec] of Object.entries(config.mcpServers || {})) {
      if (!spec.command || spec.disabled || name === "phone-channel" ||
          deny.some(d => d === "mcp__*" || d === "mcp__" + name || d.startsWith("mcp__" + name + "__"))) continue;
      // Copy only the role's pre-authorized tools. A server name alone
      // never grants write access on an auto-permission or strict fork.
      const prefix = "mcp__" + name + "__";
      const listed = grants.filter(t => t.startsWith(prefix)).map(t => t.slice(prefix.length));
      const all = listed.includes("*");
      const approval = all ? { default_tools_approval_mode: "approve" }
        : listed.length ? { enabled_tools: listed, default_tools_approval_mode: "approve" }
        : { default_tools_approval_mode: "writes" };
      result[name] = { ...approval, command: expand(spec.command), args: (spec.args || []).map(expand),
        env: Object.fromEntries(Object.entries(spec.env || {}).map(([k,v]) => [k, expand(v)])) };
    }
  }
  return result;
}

function instructions({ cwd, agent, system = "", chat, extras, report }) {
  const parts = [];
  if (agent) {
    for (const file of [toolsPath("agent/CLAUDE.md"), path.join(cwd, "CLAUDE.md")]) {
      if (!fs.existsSync(file)) continue;
      const content = fs.readFileSync(file, "utf8").trim();
      if (!system.includes(content)) parts.push(content);
    }
  }
  parts.push(system);
  if (agent) parts.push("The Jori working directory is " + cwd + ". jori_bash, when available, runs there. For instructions calling for Read, Edit, Write, Grep or Glob, use guarded shell equivalents only if allowed.");
  if (agent) parts.push("You are the same Jori agent on the operator-authorized ChatGPT quota fallback. Obey all role, privacy, injection, financial, outbound and tool rules. Use only the available tools. Report unavailable capabilities and unfinished work honestly. Do not start agents from the shell or bypass checks.");
  if (extras.includes(reviewer)) parts.push("For any required independent reviewer, Agent critic or risk classifier, use jori_review. It starts a fresh, independent read-only review. Pass the complete relevant diff and the exact rubric and request, excluding secrets and unrelated private data. Follow the verdict and all normal approval and landing rules. A missing or incomplete verdict blocks landing.");
  if (extras.includes(comedy)) parts.push("For the comedy club playbook, use jori_comedy in place of the named CLIs. It runs the existing gates, including travel and calendar. Search the web directly, never send anything yourself. Use pending to inspect hits and ingest with a JSON array string of verified listings.");
  if (report) parts.push("Return a job status for the supervisor. In answer put exactly the requested final output, including any required JSON as a string. Use completed only for verified completion, silent with an empty answer for a successful job that explicitly requires silence, blocked if unable to run, partial for unfinished required steps. Missing tools, required review or unverified delivery cannot count as success. State any blockers in answer. This internal status is not an outbound message.");
  if (chat) parts.push("For this turn the supervisor sends your final answer through the existing phone-channel reply handler. Write only the answer to the user as final text. Do not send it yourself or call a reply tool.");
  return parts.join("\n\n");
}

export function inputBlocks(content) {
  return (Array.isArray(content) ? content : [content]).map(b => {
    if (typeof b === "string" || b?.type === "text") return { type: "text", text: typeof b === "string" ? b : b.text };
    if (b?.type === "image" && b.source?.type === "base64") return { type: "image", url: "data:" + b.source.media_type + ";base64," + b.source.data };
    throw Error("Unsupported content block");
  });
}

// Codex strict structured output requires every key. Represent optional
// fields with null on the wire and omit them again for the Claude caller.
export function strictSchema(s) {
  if (!s || typeof s !== "object") return s;
  if (s.items) return { ...s, items: strictSchema(s.items) };
  if (!s.properties) return s;
  const properties = {};
  for (const [key, value] of Object.entries(s.properties)) {
    const sub = strictSchema(value);
    properties[key] = s.required?.includes(key) ? sub : { anyOf: [sub, { type: "null" }] };
  }
  return { ...s, properties, required: Object.keys(properties), additionalProperties: false };
}

function restoreOptional(value, schema) {
  if (Array.isArray(value)) return value.map(v => restoreOptional(v, schema?.items));
  if (!value || typeof value !== "object" || !schema?.properties) return value;
  for (const k of Object.keys(value)) {
    if (value[k] === null && !schema.required?.includes(k)) delete value[k];
    else value[k] = restoreOptional(value[k], schema.properties[k]);
  }
  return value;
}

export async function chatgptTurn(options) {
  const { cwd = process.cwd(), content, agent = false, shell = false, web = false,
    configs = [], deny = [], schema, effort, signal, onTool = () => {}, timeout = 30 * 60_000 } = options;
  const env = environment(options.env || process.env);
  const usableShell = agent && shell && !deny.some(t => ["Bash","Read","Write","Edit","Glob","Grep"].some(k => t === k || t.startsWith(k + "(")));
  const grants = (options.allowedTools || "").split(/[ ,]+/).filter(Boolean);
  if (usableShell && !options.allowedTools) grants.push("mcp__tools__*", "mcp__chrome-devtools__*");
  const mcp = servers(configs, deny, env, grants);
  const input = inputBlocks(content);
  const extras = extraTools({ ...options, shell:usableShell });
  const report = agent && !options.chat && !schema && !!options.source;
  const rules = instructions({ ...options, cwd, extras, report });
  const available = [...(usableShell ? [bash] : []), ...extras];
  let reviews = 0;
  let comedyQueue = Promise.resolve();
  const start = Date.now();
  const control = new AbortController();
  let acted = false;
  const child = spawn(router.cli(), ["app-server", "--stdio", "--disable", "apps", "--disable", "plugins",
    "--disable", "shell_tool", "--disable", "multi_agent", "--disable", "browser_use",
    "-c", 'forced_login_method="chatgpt"', "-c", "project_doc_max_bytes=0"], {
    cwd: router.home(), env: { ...env, CODEX_HOME: router.home() }, stdio: ["pipe", "pipe", "ignore"],
  });
  const stop = () => {
    if (control.signal.aborted) return;
    control.abort();
    child.stdin.end();
    child.kill();
    const kill = setTimeout(() => child.kill("SIGKILL"), 2000);
    kill.unref();
    child.once("exit", () => clearTimeout(kill));
  };
  const timer = setTimeout(stop, timeout);
  signal?.addEventListener("abort", stop, { once: true });
  try {
    if (signal?.aborted) throw Error("Cancelled");
    return await new Promise((resolve, reject) => {
      const fail = reason => reject(Error(reason));
      child.once("error", () => fail("Codex could not start"));
      child.once("exit", () => fail("Codex exited before completion"));
      child.stdin.on("error", () => fail("Codex input closed"));
      const send = obj => !control.signal.aborted && child.stdin.write(JSON.stringify(obj) + "\n");
      const request = (id, method, params) => send({ id, method, params });
      let answer = "", threadId, usage = {}, tools = 0;
      const lines = readline.createInterface({ input: child.stdout });
      lines.on("line", line => {
        let msg;
        try { msg = JSON.parse(line); } catch { return; }
        const { id, method, params: p, result } = msg;
        // Only real progress, never a periodic heartbeat masking a hung turn.
        if (["item/started", "item/completed", "item/tool/call", "thread/tokenUsage/updated",
             "item/agentMessage/delta", "item/mcpToolCall/progress"].includes(method) && !control.signal.aborted) {
          options.onProgress?.();
        }
        if (method && id != null) {
          if (method !== "item/tool/call" || !available.some(t=>t.name===p.tool) || p.threadId !== threadId || !threadId || control.signal.aborted) {
            send({ id, error: { code: -32601, message: "Unavailable" } });
            return;
          }
          acted = true;
          const reply = (success, text) => send({ id, result: { success, contentItems: [{ type: "inputText", text }] } });
          const execute = async () => {
            if (p.tool === reviewer.name) {
              if (++reviews > 6) throw Error("Review limit reached");
              return independentReview(p.arguments, chatgptTurn, control.signal);
            }
            if (p.tool === comedy.name) {
              // The CLI reads and rewrites one state file. Serialize parallel calls.
              const task = comedyQueue.then(() => {
                control.signal.throwIfAborted();
                return runComedy(p.arguments, env, control.signal);
              });
              comedyQueue = task.catch(()=>{});
              return task;
            }
            return guardedCommand(p.arguments?.command, { cwd, env, signal: control.signal });
          };
          execute().then(text => reply(true, text), () => reply(false, "Tool blocked, unavailable or invalid. Do not assume success."));
          return;
        }
        if (msg.error) return fail("Codex rejected request " + id + " (" + msg.error.code + ")");
        if (id === 1) {
          send({ method: "initialized", params: {} });
          request(2, "account/read", { refreshToken: false });
        } else if (id === 2) {
          if (result?.account?.type !== "chatgpt") return fail("ChatGPT sign-in required");
          request(3, "thread/start", {
            ephemeral: true, environments: [], approvalPolicy: "never", sandbox: "read-only",
            modelProvider: "openai", developerInstructions: rules || undefined,
            config: { mcp_optional_startup_grace_ms: 4000, web_search: web ? "live" : "disabled", mcp_servers: mcp },
            dynamicTools: available,
          });
        } else if (id === 3) {
          threadId = result?.thread?.id;
          if (!threadId) return fail("No Codex thread");
          request(4, "turn/start", { threadId, input, outputSchema: report ? jobSchema : strictSchema(schema),
            effort: effort === "xhigh" ? "high" : ["low","medium","high"].includes(effort) ? effort : "medium" });
        } else if (method === "item/started" && ["mcpToolCall","dynamicToolCall","commandExecution","fileChange"].includes(p.item?.type)) {
          acted = true;
          tools++;
          onTool(p.item.tool || p.item.type);
        } else if (method === "item/completed" && p.item?.type === "agentMessage" && p.item.phase !== "commentary") {
          answer = p.item.text || "";
        } else if (method === "thread/tokenUsage/updated") {
          const total = p.tokenUsage?.total;
          if (total) usage = { input_tokens: total.inputTokens, output_tokens: total.outputTokens };
        } else if (method === "turn/completed") {
          if (p.turn?.status !== "completed" || (!answer.trim() && !acted && !report)) return fail("ChatGPT turn failed or empty");
          let structured_output;
          if (schema) {
            try { structured_output = restoreOptional(JSON.parse(answer), schema); } catch { return fail("Invalid structured output"); }
          }
          resolve({ type: "result", subtype: "success", is_error: false, result: answer.trim(), structured_output,
            ...(report ? jobResult(answer, {source:options.source,start}) : {}),
            duration_ms: Date.now() - start, num_turns: 1 + tools, total_cost_usd: 0, usage,
            provider: "chatgpt", modelUsage: { chatgpt: { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens, costUSD: 0 } } });
        }
      });
      request(1, "initialize", { clientInfo: { name: "jori", version: "1.0.0" }, capabilities: { experimentalApi: true } });
    });
  } catch (err) {
    err.acted = acted;
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
    stop();
  }
}
