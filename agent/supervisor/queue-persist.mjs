// queue-persist.mjs — durable disk persistence for the dispatcher queue.
//
// The dispatcher's queue + inFlight live in memory. The in-process restart()
// flow transfers them between dispatcher instances correctly, but a whole-
// process restart (launchd respawn, OOM, panic, cron-killed) drops them (e.g.
// a job queued by a cron burst, lost when the process restarts a minute later).
//
// This module saves queue+inFlight to disk atomically on every mutation so
// the next process can replay them.

import fs from "node:fs";
import path from "node:path";

export class QueuePersist {
  constructor(filePath) {
    this.filePath = filePath;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
  }

  // A tool-capable fallback can act inside a stdio server before we see
  // its first event. Checkpoint before handing over the task. A confirmed
  // pre-action failure may remove the checkpoint and retry as usual.
  beginFallback(dispatcher) {
    const item = dispatcher?.inFlight;
    if (!item) throw Error("Missing in-flight fallback dispatch");
    item.fallbackStarted = Date.now();
    try { this.save(dispatcher, true); }
    catch (err) { delete item.fallbackStarted; throw err; }
    return () => {
      if (dispatcher.inFlight !== item) return;
      delete item.fallbackStarted;
      this.save(dispatcher);
    };
  }

  // Preserve uncertain work for reconciliation, never execute it a second
  // time on restart. Use the same private location as the queue.
  interrupt(dispatcher) {
    const item = dispatcher?.inFlight;
    if (!item?.fallbackStarted) return false;
    const file = this.filePath + ".interrupted.jsonl";
    const at = new Date().toISOString();
    fs.appendFileSync(file, JSON.stringify({ at, item }) + "\n", { mode: 0o600 });
    dispatcher.inFlight = null;
    this.save(dispatcher, true);
    console.error("[queue-persist] interrupted fallback set aside", item.id);
    this.onInterrupted?.(item);
    return true;
  }

  save(dispatcher, strict = false) {
    const queue = dispatcher?.queue || [];
    const inFlight = dispatcher?.inFlight || null;
    if (queue.length === 0 && !inFlight) {
      try { fs.unlinkSync(this.filePath); } catch (e) { if (strict && e.code !== "ENOENT") throw e; }
      return;
    }
    const payload = {
      version: 1,
      savedAt: Date.now(),
      queue,
      inFlight,
    };
    const tmp = this.filePath + ".tmp." + process.pid;
    try {
      fs.writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
      fs.renameSync(tmp, this.filePath);
    } catch (err) {
      if (strict) throw err;
      console.error(`[queue-persist] save failed: ${err.message}`);
    }
  }

  load() {
    let data;
    try {
      if (!fs.existsSync(this.filePath)) return null;
      data = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      if (data.version !== 1) return null;
    } catch (err) {
      console.error(`[queue-persist] load failed: ${err.message} — starting empty`);
      return null;
    }
    this.interrupt(data);
    return { queue: data.queue || [], inFlight: data.inFlight || null };
  }
}
