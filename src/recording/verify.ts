import { readFileSync } from "node:fs";
import { replaySession } from "./replay.js";

const path = process.argv[2];
if (!path) {
  console.error("Usage: bun src/recording/verify.ts <recording.jsonl>");
  process.exit(2);
}

const lines = readFileSync(path, "utf-8").split("\n").filter((line) => line !== "");
const events = lines.map((line) => JSON.parse(line));
const count = (kind: string) => events.filter((event) => event.kind === kind).length;
const recorded = events
  .filter((event) => event.kind === "act")
  .map(({ address, args }) => ({ address, args }));
const replayed = replaySession(lines);
const identical = JSON.stringify(recorded) === JSON.stringify(replayed);
const seconds = Math.round((events.at(-1)?.t ?? 0) / 1000);
const byAddress = new Map<string, number>();
for (const act of recorded) byAddress.set(act.address, (byAddress.get(act.address) ?? 0) + 1);

console.log(`Scene: ${events[0].scene.name}`);
console.log(`Length: ${seconds} s, ${count("tick")} ticks`);
console.log(`Inputs: ${count("quality")} quality values, ${count("gesture")} gestures`);
console.log(`Draws: ${count("draw")}`);
console.log(`Acts: ${recorded.length}`);
for (const [address, n] of [...byAddress].sort()) console.log(`  ${n}  ${address}`);
console.log(identical ? "Replay matches the recording." : "REPLAY DIFFERS from the recording.");
process.exit(identical ? 0 : 1);
