import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import router from "../lib/subscription-router.cjs";
import { chatgptTurn, servers, strictSchema, inputBlocks } from "../lib/chatgpt-turn.mjs";
import { QuotaFallback } from "../agent/supervisor/quota-fallback.mjs";
import { listenForReplies } from "../lib/fallback-reply.mjs";
import { isSilentRefusal } from "../agent/supervisor/dispatcher.mjs";
import { findAccesses } from "../lib/secrets-guard.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const original = { ...process.env };
let dir, config;
function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode: 0o700 });
}
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "subscription-test-"));
  process.env.HOME = dir;
  process.env.JORI_HOME = root;
  process.env.JORI_LOCAL_DIR = path.join(dir, "local");
  delete process.env.JORI_CHATGPT_FALLBACK;
  config = path.join(dir, "local/config/chatgpt-fallback.json");
  write(config, JSON.stringify({ enabled: true, host: os.hostname() }));
  fs.mkdirSync(router.home(), { recursive: true });
  write(router.claude(), `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(process.env.HOME+"/called","C");
if (process.env.PASS) console.log("Claude ok");
else {console.log(process.env.REFUSAL || "You've hit your weekly limit · resets tomorrow"); process.exitCode=1;}`);
  write(router.cli(), `#!/usr/bin/env node
const fs = require("node:fs");
if(process.env.OPENAI_API_KEY || process.env.ANTHROPIC_API_KEY || process.env.CLAUDE_CODE_OAUTH_TOKEN) process.exit(9);
fs.appendFileSync(process.env.HOME+"/called","G");
const say = obj => console.log(JSON.stringify(obj));
require("node:readline").createInterface({ input:process.stdin }).on("line", l=>{
  const {id,params}=JSON.parse(l);
  if(id===1) say({id,result:{}});
  if(id===2) say({id,result:{account:{type: process.env.BAD_ACCOUNT ? "apiKey":"chatgpt"}}});
  if(id===3) {
    if(!params.ephemeral || params.environments.length || params.sandbox!=="read-only") process.exit(8);
    fs.writeFileSync(process.env.HOME+"/thread",JSON.stringify(params));
    say({id,result:{thread:{id:"stub"}}});
  }
  if(id===4) {
    say({id,result:{}});
    say({method:"item/completed",params:{item:{type:"agentMessage",phase:"commentary",text:"hidden"}}});
    say({method:"item/completed",params:{item:{type:"agentMessage",phase:"final_answer",text:params.outputSchema ? '{"ok":true,"x":null}':"Answer: "+params.input[0].text}}});
    say({method:"turn/completed",params:{turn:{status:"completed"}}});
  }
});`);
});
afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key];
  Object.assign(process.env, original);
  fs.rmSync(dir, { recursive: true, force: true });
});
const call = (args = [], env = {}) => spawnSync(path.join(root, "bin/subscription-model"), ["-p", ...args],
  { input: "work", encoding: "utf8", cwd: dir, timeout: 10000, env: { ...process.env, ...env } });
const calls = () => fs.readFileSync(path.join(dir,"called"), "utf8");
const rejected = { status:"rejected", rateLimitType:"seven_day", resetsAt: Date.now()/1000 + 600 };
const limit = { type:"rate_limit_event", rate_limit_info:rejected };
const result = { type:"result", is_error:true, num_turns:1, total_cost_usd:0, result:"You've hit your weekly limit" };
const ok = { type:"result", provider:"chatgpt", num_turns:1, total_cost_usd:0, result:"answer" };

test("private opt-in, warnings, overage and deadlines", () => {
  assert.equal(router.remember({status:"allowed_warning", utilization:1}), null);
  assert.equal(router.remember({...rejected, isUsingOverage:true}), null);
  assert.equal(router.active(), null);
  const q = router.remember(rejected);
  assert.equal(q.until, rejected.resetsAt*1000);
  assert.equal(router.active(q.until), null);
  assert.equal(router.remember({status:"rejected"}, 500).until, 900500);
  assert.equal(router.remember({...rejected, resetsAt:9999999}, 500).until, 3600500);
  write(config, JSON.stringify({enabled:true,host:"some-other-host.invalid"}));
  assert.equal(router.enabled(), false);
  write(config, "bad config");
  assert.equal(router.enabled(), false);
});

test("one-shot refusal retries once, then every caller switches until expiry", () => {
  const env = {OPENAI_API_KEY:"fake", ANTHROPIC_API_KEY:"fake", CLAUDE_CODE_OAUTH_TOKEN:"fake"};
  const r = call(["--tools",""], env);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(),"Answer: work");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir,"thread"))).dynamicTools,[]);
  const follow = call(["--output-format","json","--json-schema",JSON.stringify({type:"object",properties:{ok:{type:"boolean"},x:{type:"string"}},required:["ok"]})]);
  assert.deepEqual(JSON.parse(follow.stdout).structured_output,{ok:true});
  assert.equal(calls(),"CGG");
  router.remember({status:"rejected"},1);
  assert.equal(call([], {PASS:"1"}).stdout.trim(),"Claude ok");
  assert.equal(calls(),"CGGC");
});

test("auth, generic failures, quoted limits and partial actions never replay", () => {
  for (const REFUSAL of ["Not logged in","HTTP 429","You've hit your limit\nexample","timeout"]) {
    assert.equal(call([], {REFUSAL}).status,1);
  }
  assert.equal(call(["--output-format","json"], {REFUSAL:JSON.stringify({...result,num_turns:2})}).status,1);
  assert.equal(calls(),"CCCCC");
  assert.ok(router.active());
  call(["--resume","session"],{PASS:"1"});
  call(["--permission-mode","dontAsk"],{PASS:"1"});
  assert.equal(calls(),"CCCCCCC");
});

test("ChatGPT-only authentication, strict tool boundaries, images and optional fields", async () => {
  await assert.rejects(chatgptTurn({content:"private",env:{...process.env,BAD_ACCOUNT:"1"}}), /sign-in/);
  assert.ok(!fs.existsSync(path.join(dir,"thread")));
  const cfg = JSON.stringify({mcpServers:{"phone-channel":{command:"node"},tools:{command:"node"},safe:{command:"node",args:["${JORI_HOME}/read"]}}});
  assert.deepEqual(servers([cfg],["mcp__tools__write"],{JORI_HOME:"/tmp"}),{safe:{default_tools_approval_mode:"writes",command:"node",args:["/tmp/read"],env:{}}});
  const scoped = servers([cfg],[],{},["mcp__tools__read"]);
  assert.deepEqual(scoped.tools.enabled_tools, ["read"]);
  assert.equal(scoped.tools.default_tools_approval_mode, "approve");
  assert.equal(strictSchema({type:"object",properties:{optional:{type:"string"}}}).additionalProperties,false);
  assert.equal(inputBlocks([{type:"image",source:{type:"base64",media_type:"image/png",data:"AA=="}}])[0].url,"data:image/png;base64,AA==");
  assert.equal(findAccesses({tool_name:"Read",tool_input:{file_path:path.join(router.home(),"auth.json")}})[0].kind,"codex-login");
});

test("a first-call rejection is intercepted before either dispatcher holds, subsequent jobs skip Claude", async () => {
  const events = [];
  const session = new QuotaFallback({cwd:dir}, {}, [], e=>events.push(e), async () => ok);
  assert.equal(session.send("hello",true),false);
  assert.ok(session.consume(limit));
  assert.ok(session.consume({type:"assistant",error:"rate_limit"}));
  assert.ok(session.consume(result));
  await new Promise(setImmediate);
  assert.deepEqual(events.map(e=>e.type),["assistant","result"]);
  assert.equal(isSilentRefusal(events[1]),false);
  assert.equal(session.send("next",true),true);
  await new Promise(setImmediate);
  assert.equal(events.length,4);
  assert.equal(session.send("/compact",true),false);
  session.stop();
});

test("after a tool action never repeat the original turn, even when the fallback itself fails", async () => {
  const events = [];
  let count = 0;
  const s = new QuotaFallback({cwd:dir}, {}, [], e=>events.push(e), async o => {count++;o.onTool();throw Error("lost");});
  s.send("one",true);
  s.consume({type:"assistant",message:{content:[{type:"tool_use"}]}});
  s.consume(limit);
  s.consume({...result,num_turns:3});
  assert.equal(count,0);
  assert.ok(s.send("two",true));
  await new Promise(setImmediate);
  assert.equal(count,1);
  assert.ok(events.at(-1).num_turns > 1);
  s.stop();
});

test("a failure before work hands quota back to the existing retry path", async () => {
  const events = [];
  const s = new QuotaFallback({cwd:dir}, {}, [], e=>events.push(e), async () => {throw Error("offline");});
  s.send("test",true);
  s.consume(limit);
  s.consume(result);
  await new Promise(setImmediate);
  assert.deepEqual(events.map(e=>e.type),["rate_limit_event","result"]);
  assert.equal(events[1].num_turns,1);
  assert.equal(events[1].fallbackFailed, true);
  s.stop();
});

test("a quota refusal on listener startup never runs an empty task or holds the next turn", async () => {
  const events = [];
  let init = true, calls = 0;
  const session = new QuotaFallback({cwd:dir, isChatInit:()=>init, isChatReply:()=>false},
    {}, [], e=>events.push(e), async () => { calls++; return ok; });
  try {
    assert.equal(session.send("boot",false),false);
    session.consume(limit);
    session.consume(result);
    await new Promise(setImmediate);
    assert.equal(calls,0);
    assert.deepEqual(events.map(e=>e.type),["result"]);
    assert.equal(events[0].provider,"listener");
    assert.ok(router.active());
    init = false;
    assert.equal(session.send("wake",true),true);
    await new Promise(setImmediate);
    assert.equal(calls,1);
    assert.equal(events.at(-1).provider,"chatgpt");
  } finally { session.stop(); }
});

test("one final answer goes through the original phone handler exactly once", async () => {
  const env = {}, replies = [], events = [];
  const s = new QuotaFallback({cwd:dir,isChatReply:()=>true}, env, [], e=>events.push(e), async () => ok);
  const server = listenForReplies(env.JORI_REPLY_SOCKET, async message => { replies.push(message); return { content:[] }; });
  try {
    await once(server,"listening");
    router.remember(rejected);
    assert.equal(s.send("init",false),false);
    assert.equal(s.send("chat",true),true);
    for (let i=0;i<100 && !events.length;i++) await new Promise(resolve=>setTimeout(resolve,10));
    assert.deepEqual(replies,["answer"]);
    assert.equal(events[0].message.content[0].name,"mcp__phone-channel__reply");
    assert.equal(events.at(-1).provider,"chatgpt");
  } finally {server.close();s.stop();}
});

test("a real stream child stays alive across quota refusal, fallback, expiry and Claude recovery", async () => {
  const { ClaudeSession } = await import("../agent/supervisor/claude-session.mjs");
  const stub = path.join(dir, "stream.cjs");
  write(stub, `let n=0;require("node:readline").createInterface({input:process.stdin}).on("line",()=>{
    const send=x=>console.log(JSON.stringify(x));
    if (++n===1) {
      send({type:"system",subtype:"init",session_id:"one"});
      send(${JSON.stringify(limit)});
      send({type:"assistant",error:"rate_limit"});
      send(${JSON.stringify(result)});
    } else send({type:"result",result:"restored",num_turns:1,total_cost_usd:1});
  });`);
  const session = new ClaudeSession({agentEnvId:"ops",model:"stub",cwd:dir,sessionId:"one",claudeBin:[process.execPath,stub]});
  const send = async content => {
    const response = once(session,"result",{signal:AbortSignal.timeout(8000)});
    session.send(content);
    return (await response)[0];
  };
  try {
    await session.start();
    const pid = session.child.pid;
    assert.equal((await send("first")).result,"Answer: first");
    assert.equal((await send("next")).provider,"chatgpt");
    router.remember({status:"rejected"},1);
    assert.equal((await send("third")).result,"restored");
    assert.equal(session.child.pid,pid);
  } finally { await session.stop(); }
});

test("the allowance governor frees held jobs on rejection and respects an explicit delay", () => {
  write(path.join(dir,"local/config/allowance-brake.json"),JSON.stringify({jobs:{review:{importance:"important"}}}));
  const state = path.join(dir,"state.json");
  const check = () => spawnSync(path.join(root,"bin/allowance-brake"),["check","review","--state",state,"--events-dir",dir,"--json"],{encoding:"utf8"});
  router.remember(rejected);
  const r=check();
  assert.equal(r.status,0,r.stderr);
  assert.match(JSON.parse(r.stdout).reason,/ChatGPT/);
  write(state,JSON.stringify({answers:{review:{choice:"delay",resets_at:new Date(Date.now()+60000).toISOString()}}}));
  assert.equal(check().status,3);
});

test("the warm judge retries its refused call and routes already queued work", async () => {
  const { WarmClaude } = await import("../lib/warm-claude.mjs");
  let starts = 0;
  const judge = new WarmClaude({model:"stub",spawnFn:() => {
    starts++;
    return spawn(process.execPath, ["-e", `process.stdin.once("data",()=>{
      console.log(JSON.stringify(${JSON.stringify(limit)}));
      console.log(JSON.stringify(${JSON.stringify(result)}));
    });`]);
  }});
  try {
    const answers = await Promise.all([judge.run("first"), judge.run("second")]);
    assert.deepEqual(answers,["Answer: first","Answer: second"]);
    assert.equal(starts,1);
    assert.equal(calls(),"GG");
  } finally { judge.close(); }
});
