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

test("interrupted fallback stays out of the queue on cold and in-process restarts", async () => {
  const { QueuePersist } = await import("../agent/supervisor/queue-persist.mjs");
  const file = path.join(dir,"queue.json");
  const saved = new QueuePersist(file);
  const held = [];
  saved.onInterrupted = item => held.push(item.id);
  const d = { inFlight:{ id:"first" }, queue:[{id:"later"}] };
  saved.beginFallback(d);
  const restored = saved.load();
  assert.deepEqual(restored,{ inFlight:null,queue:[{id:"later"}] });
  assert.deepEqual(saved.load(),restored);
  d.inFlight = {id:"second"};
  saved.beginFallback(d);
  assert.ok(saved.interrupt(d));
  assert.equal(d.inFlight,null);
  assert.deepEqual(held,["first","second"]);
  assert.equal(fs.statSync(file+".interrupted.jsonl").mode & 0o077,0);
  d.inFlight = {id:"safe"};
  const clear = saved.beginFallback(d);
  clear();
  assert.equal(saved.load().inFlight.id,"safe");
});

test("progress reaches the watchdog without publishing tool data", async () => {
  let updates = 0;
  await chatgptTurn({content:"test",onProgress:()=>updates++});
  assert.equal(updates,2);
});

test("a probe window lets a scheduled job run while Claude gets first refusal", () => {
  write(path.join(dir,"local/config/allowance-brake.json"),JSON.stringify({jobs:{review:{importance:"important"}}}));
  const now = Date.now();
  const info = {...rejected,resetsAt:now/1000+7200};
  router.remember(info,now-4000000);
  assert.equal(router.active(),null);
  assert.equal(router.windowState().resetsAt,info.resetsAt);
  const r=spawnSync(path.join(root,"bin/allowance-brake"),["check","review","--state",path.join(dir,"state.json"),"--events-dir",dir,"--json"],{encoding:"utf8"});
  assert.equal(r.status,0,r.stderr);
  assert.match(JSON.parse(r.stdout).reason,/recheck/);
  assert.equal(call([], {PASS:"1"}).stdout.trim(),"Claude ok");
  assert.equal(router.windowState(),null);
  router.remember(info);
  assert.equal(router.remember({status:"rejected"}).resetsAt,info.resetsAt);
  assert.equal(router.windowState(info.resetsAt*1000),null);
});

test("background outcomes separate unfinished work from a quiet success", async () => {
  const {jobResult}=await import("../lib/chatgpt-turn.mjs");
  const start=Date.now()-2000;
  const read=(outcome,answer,source="routine")=>jobResult(JSON.stringify({outcome,answer}),{source,start,root:dir});
  assert.equal(read("partial","review unavailable").is_error,true);
  assert.equal(read("blocked","missing").is_error,true);
  assert.equal(read("completed","").is_error,true);
  assert.equal(read("silent","").is_error,false);
  assert.equal(read("completed","OK","dream-deep").outcome,"unverified");
  write(path.join(dir,"data/dream-deep-state.json"),JSON.stringify({last_run_at:new Date().toISOString()}));
  write(path.join(dir,"data/dream-deep-log.jsonl"),"{}\n");
  assert.equal(jobResult("",{source:"dream-deep",start,root:dir}).outcome,"silent");
  assert.ok(jobResult("",{source:"dream-deep",start:Date.now()+1,root:dir}).is_error);
  const f=path.join(dir,"out.json");
  write(f,JSON.stringify({...ok,result:"",outcome:"silent"}));
  const response=spawnSync(process.execPath,[path.join(root,"bin/fork-cost-record"),"routine",f],{encoding:"utf8"});
  assert.equal(response.stdout.trim(),"[completed silently]");
});

test("an unfinished fallback job pages once, by name and outcome, until Claude is back", async () => {
  const {IncompletePages}=await import("../agent/supervisor/quota-fallback.mjs");
  const pages=new IncompletePages();
  const miss=outcome=>({provider:"chatgpt",is_error:true,outcome});
  const first=pages.page(miss("partial"),"watch-action","0a1b2c");
  for (const part of ["ChatGPT could not finish background task","watch-action","partial","0a1b2c"]) assert.ok(first.includes(part),part);
  assert.ok(pages.page(miss("blocked"),"hum","3d4e5f").includes("hum (blocked, 3d4e5f)"));
  assert.equal(pages.page(miss("partial"),"hum","6a7b8c"),null);
  assert.equal(pages.page({provider:"chatgpt",is_error:false,outcome:"silent"},"hum","b1"),null);
  assert.equal(pages.page({is_error:true,fallbackFailed:true},"hum","b2"),null);
  assert.equal(pages.page(miss("partial"),"hum","b3"),null);
  assert.equal(pages.page({is_error:false,num_turns:3},"daily-summary","c1"),null);
  assert.ok(pages.page(miss("interrupted"),"hum","d1").includes("hum (interrupted, d1)"));
});

test("the process manager's activity clock restarts at dispatch and moves with fallback progress", () => {
  // agent/bin/process-manager.mjs SIGKILLs an ops tier whose in-flight turn has
  // a lastEventAgeMs past its threshold. A ChatGPT turn makes no Claude stream
  // events, so without these touches the idle time before a dispatch counted as
  // the turn's silence and healthy turns were killed seconds after they began.
  const src=fs.readFileSync(path.join(root,"agent/supervisor/index.mjs"),"utf8");
  const at=src.indexOf('this.dispatcher.on("dispatching", (item) => {');
  assert.notEqual(at,-1);
  assert.ok(src.slice(at,at+120).includes("this.state.touch();"),"a dispatch must restart the activity clock");
  const progress=src.split("\n").find(l=>l.trim().startsWith("fallbackProgress:"));
  assert.ok(progress?.includes("this.state.touch()"),"fallback progress must refresh the activity clock");
});

test("reviewer uses a separate tool-free turn with no inherited shell, history, or MCP",async()=>{
  const {extraTools,independentReview,reviewer}=await import("../lib/fallback-tools.mjs");
  assert.deepEqual(extraTools({agent:true,shell:true}),[reviewer]);
  assert.deepEqual(extraTools({agent:true,shell:true,deny:["Agent"]}),[]);
  assert.deepEqual(extraTools({agent:true,shell:false}),[]);
  const result=await independentReview({rubric:"accuracy",request:"add",evidence:"a-b"},async o=>{
    assert.ok(!o.agent && !o.shell && !o.web && !o.configs);
    assert.equal(JSON.parse(o.content).evidence,"a-b");
    return {result:"UNSAFE"};
  });
  assert.equal(result,"UNSAFE");
  await assert.rejects(independentReview({rubric:"test"},()=>{}));
});

test("comedy job forwards the roster and offers only validated CLI operations",async()=>{
  const {extraTools,comedyCommand,comedy}=await import("../lib/fallback-tools.mjs");
  const {comedyDispatch}=await import("../bin/comedy-club-watch-run");
  const d=comedyDispatch("Direction A",{roster_slice:["A. Comic"]});
  assert.equal(d.job,"comedy-club-watch");
  assert.ok(d.task.includes("A. Comic"));
  const role={agent:true,shell:false,source:d.source};
  assert.deepEqual(extraTools(role),[comedy]);
  assert.deepEqual(extraTools({...role,deny:["Bash"]}),[]);
  assert.deepEqual(extraTools({...role,source:"chat"}),[]);
  assert.deepEqual(comedyCommand({operation:"pending"}).args,["--pending"]);
  assert.throws(()=>comedyCommand({operation:"ingest",listings:'[{"url":"file:///private"}]'}));
  assert.throws(()=>comedyCommand({operation:"deliver",keys:["--ingest"]}));
  assert.throws(()=>comedyCommand({operation:"bash"}));
  assert.deepEqual(comedyCommand({operation:"ingest",listings:"[]"}).args,["--ingest","-"]);
});
