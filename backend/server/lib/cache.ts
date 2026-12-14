interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

class CacheService {
  private pending = new Map<string, Map<string, Promise<unknown>>>();
  private stores = new Map<string, Map<string, CacheEntry<any>>>();

  private getStore(name: string): Map<string, CacheEntry<any>> {
    if (!this.stores.has(name)) {
      this.stores.set(name, new Map());
    }
    return this.stores.get(name)!;
  }

  get<T>(store: string, key: string): T | undefined {
    const s = this.getStore(store);
    const entry = s.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
      s.delete(key);
      return undefined;
    }
    s.delete(key);
    s.set(key, entry);
    return entry.value as T;
  }

  set<T>(store: string, key: string, value: T, ttlSeconds: number): void {
    const s = this.getStore(store);
    // Limit memory even for one-off searches whose expired keys are never read again.
    s.delete(key);
    const capacity = store === 'past' ? 5 : 256;
    if (s.size >= capacity) s.delete(s.keys().next().value!);
    s.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
  }

  async getOrLoad<T>(store: string, key: string, ttlSeconds: number, load: () => Promise<T>,
    shouldCache: (value: T) => boolean = () => true): Promise<T> {
    const hit = this.get<T>(store, key);
    if (hit !== undefined) return hit;
    if (!this.pending.has(store)) this.pending.set(store, new Map());
    const pending = this.pending.get(store)!;
    const existing = pending.get(key);
    if (existing) return existing as Promise<T>;

    const request = Promise.resolve().then(load);
    pending.set(key, request);
    try {
      const value = await request;
      // A write may have invalidated this key while the old read was running.
      if (pending.get(key) === request && shouldCache(value)) this.set(store, key, value, ttlSeconds);
      return value;
    } finally {
      if (pending.get(key) === request) pending.delete(key);
    }
  }

  invalidate(store: string, key?: string): void {
    if (key !== undefined) {
      this.pending.get(store)?.delete(key);
      this.getStore(store).delete(key);
    } else {
      this.clear(store);
    }
  }

  invalidatePattern(store: string, pattern: string): void {
    const regex = new RegExp(pattern);
    for (const keys of [this.getStore(store), this.pending.get(store)]) {
      if (keys) for (const k of keys.keys()) if (regex.test(k)) keys.delete(k);
    }
  }

  clear(store: string): void {
    this.pending.get(store)?.clear();
    this.stores.delete(store);
  }

  getTTL(storeName: string): number {
    const envMap: Record<string, string> = {
      present: 'CACHE_PRESENT_TTL_SECONDS',
      past: 'CACHE_PAST_TTL_SECONDS',
      search: 'CACHE_SEARCH_TTL_SECONDS',
      chat: 'CACHE_CHAT_TTL_SECONDS',
      geocode: 'GEOCODE_CACHE_TTL_SECONDS',
    };
    const envKey = envMap[storeName];
    if (envKey) {
      const val = Number(process.env[envKey]);
      if (Number.isFinite(val) && val > 0) return val;
    }
    const defaults: Record<string, number> = {
      present: 60,
      past: 300,
      search: 900,
      chat: 900,
      geocode: 86400,
    };
    return defaults[storeName] || 300;
  }
}

export const cache = new CacheService();
