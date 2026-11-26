import { CACHE_PREFIX, DEFAULT_SETTINGS, MAX_CACHE_LIMIT_MB, SETTINGS_KEY } from "../shared/defaults";
import type { ExtensionSettings } from "../shared/types";

let generation = 0;
let queue: Promise<unknown> = Promise.resolve();
let cacheBytes: number | undefined;
const encoder = new TextEncoder();

function cacheLimit(settings?: ExtensionSettings): number {
  const limit = settings?.cacheLimitMb;
  return (typeof limit === "number" && Number.isFinite(limit) && limit >= 1 && limit <= MAX_CACHE_LIMIT_MB
    ? Math.round(limit) : DEFAULT_SETTINGS.cacheLimitMb!) * 1_000_000;
}

export function initTranslationCache(): void {
  chrome.storage?.onChanged?.addListener((changes, area) => {
    const change = changes[SETTINGS_KEY];
    if (area !== "local" || !change) return;
    const previous = change.oldValue as ExtensionSettings | undefined;
    const next = change.newValue as ExtensionSettings | undefined;
    if (next?.cacheEnabled === false && previous?.cacheEnabled !== false) generation++;
    if (cacheLimit(next) < cacheLimit(previous)) {
      void serial(async () => {
        const latest = (await chrome.storage.local.get(SETTINGS_KEY))[SETTINGS_KEY] as ExtensionSettings | undefined;
        await makeCacheRoom(cacheLimit(latest), [], 0);
      }).catch(reportCacheError);
    }
  });
}

export function currentCacheGeneration(): number {
  return generation;
}

function serial<T>(run: () => Promise<T>): Promise<T> {
  const task = queue.then(run);
  queue = task.catch(() => undefined);
  return task;
}

export function clearTranslationCache(): Promise<{ removed: number }> {
  // Invalidate obsolete work now and wait for any write already in storage.
  generation++;
  return serial(async () => {
    const keys = await cacheKeys();
    if (keys.length) await chrome.storage.local.remove(keys);
    cacheBytes = 0;
    return { removed: keys.length };
  });
}

export function writeTranslationCache(items: Record<string, unknown>, started: number, signal?: AbortSignal): Promise<void> {
  if (!Object.keys(items).length) return Promise.resolve();
  const current = () => started === generation && !signal?.aborted;
  return serial(async () => {
    if (!current()) return;
    const stored = (await chrome.storage.local.get(SETTINGS_KEY))[SETTINGS_KEY] as ExtensionSettings | undefined;
    if (!current() || stored?.cacheEnabled === false) return;
    const limit = cacheLimit(stored);
    let size = 0;
    const next: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(items)) {
      const bytes = encoder.encode(key).length + encoder.encode(JSON.stringify(value)).length;
      if (size + bytes > limit) continue;
      next[key] = value;
      size += bytes;
    }
    const keys = Object.keys(next);
    if (!keys.length) return;
    const previousBytes = await makeCacheRoom(limit, keys, size);
    if (current()) {
      await chrome.storage.local.set(next);
      cacheBytes = cacheBytes! - previousBytes + size;
    }
  }).catch(reportCacheError);
}

function reportCacheError(error: unknown): void {
  cacheBytes = undefined;
  console.warn("WuPage translation cache storage error", error);
}

async function makeCacheRoom(limit: number, incomingKeys: string[], incomingBytes: number): Promise<number> {
  const local = chrome.storage.local;
  let keys: string[] | undefined;
  if (cacheBytes === undefined) {
    keys = await cacheKeys();
    cacheBytes = await local.getBytesInUse(keys);
  }
  const previousBytes = incomingKeys.length ? await local.getBytesInUse(incomingKeys) : 0;
  let excess = cacheBytes - previousBytes + incomingBytes - limit;
  if (excess <= 0) return previousBytes;
  const replaced = new Set(incomingKeys);
  const candidates = (keys ?? await cacheKeys()).filter(key => !replaced.has(key));
  for (let start = 0; excess > 0 && start < candidates.length; start += 256) {
    const batch = candidates.slice(start, start + 256);
    const bytes = await local.getBytesInUse(batch);
    let count = batch.length;
    if (bytes > excess) {
      let low = 1;
      let high = count;
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (await local.getBytesInUse(batch.slice(0, middle)) >= excess) high = middle;
        else low = middle + 1;
      }
      count = low;
    }
    const evicted = batch.slice(0, count);
    const evictedBytes = count === batch.length ? bytes : await local.getBytesInUse(evicted);
    await local.remove(evicted);
    cacheBytes -= evictedBytes;
    excess -= evictedBytes;
  }
  return previousBytes;
}

async function cacheKeys(): Promise<string[]> {
  const local = chrome.storage.local as typeof chrome.storage.local & { getKeys?: () => Promise<string[]> };
  const keys = typeof local.getKeys === "function" ? await local.getKeys() : Object.keys(await local.get(null));
  return keys.filter(key => key.startsWith(CACHE_PREFIX));
}
