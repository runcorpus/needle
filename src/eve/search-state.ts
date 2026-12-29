import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { readRecords, writeRecord } from "./session-files";

export const slotPrefix = "search-slot-";

// Every reserved search writes one evidence file, even on zero hits. A missing
// file means discovery, attachment or search failed or was still in flight.
export async function incompleteSearch(directory: string) {
  const slots = (await readdir(directory)).filter(name => name.startsWith(slotPrefix));
  if (!slots.length) return false;
  const files: string[] = await readdir(join(directory, "searches")).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  return slots.some(name => !files.includes(name.slice(slotPrefix.length) + ".json"));
}

// Eve workers share the project directory across processes. Keep only deadlines.
const cooldowns = (root: string) => join(root, ".cooldowns");

export async function retryAfter(root: string) {
  return Math.max(0, ...await readRecords<number>(cooldowns(root)));
}

export async function checkCooldown(root: string) {
  if (await retryAfter(root) > Date.now()) throw new Error("Question deferred during registry cooldown.");
}

export async function guardSearch<T>(root: string, search: () => Promise<T>) {
  await checkCooldown(root);
  try {
    return await search();
  } catch (error) {
    const cooldown = String(error).match(/\b429\b.*?retry in (\d+) seconds?/i);
    if (cooldown) {
      const deadline = Date.now() + Number(cooldown[1]) * 1000;
      // Concurrent responses must never shorten another worker's deadline.
      await writeRecord(cooldowns(root), String(deadline), deadline);
    }
    throw error;
  }
}
