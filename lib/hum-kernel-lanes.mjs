// hum-kernel-lanes — hum lanes the kernel ships, merged into an installation's
// registry (data/hum-interests.json) by agent/scripts/hum-harvest-all.mjs.
//
// Kernel lanes every installation runs unless its registry names them (an
// entry with the same name, e.g. `"enabled": false`, wins). The registry is the
// installation's own data, so a new kernel lane would otherwise never run
// anywhere that set up before it existed.
export const KERNEL_LANES = [
  // Texts judged important/urgent that the user has not answered yet
  // (lib/messages-unanswered.mjs; jobs/hum.md § Lane note — messages_unanswered).
  { name: "messages_unanswered", script: "messages_unanswered.mjs", enabled: true, cadence_min: 30, cache_ttl_min: 0, active_window: "daily" },
];

export function withKernelLanes(registry, lanes = KERNEL_LANES) {
  const topics = Array.isArray(registry?.topics) ? registry.topics : [];
  const named = new Set(topics.map((t) => t?.name));
  return { ...registry, topics: [...topics, ...lanes.filter((l) => !named.has(l.name)).map((l) => ({ ...l }))] };
}

