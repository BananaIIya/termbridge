export type CacheBucket = {
  hits: number;
  misses: number;
  invalidations: number;
  extra: Record<string, number>;
};

const buckets = new Map<string, CacheBucket>();

function bucket(name: string): CacheBucket {
  let entry = buckets.get(name);
  if (!entry) {
    entry = { hits: 0, misses: 0, invalidations: 0, extra: {} };
    buckets.set(name, entry);
  }
  return entry;
}

export function cacheHit(name: string): void {
  bucket(name).hits += 1;
}

export function cacheMiss(name: string): void {
  bucket(name).misses += 1;
}

export function cacheInvalidate(name: string): void {
  bucket(name).invalidations += 1;
}

export function cacheExtra(name: string, key: string, n = 1): void {
  const extra = bucket(name).extra;
  extra[key] = (extra[key] ?? 0) + n;
}

export function cacheStatsSnapshot(): Record<string, CacheBucket> {
  const out: Record<string, CacheBucket> = {};
  for (const [name, value] of buckets) {
    out[name] = { hits: value.hits, misses: value.misses, invalidations: value.invalidations, extra: { ...value.extra } };
  }
  return out;
}

export function cacheStatsReset(): void {
  buckets.clear();
}

export function cacheEnabled(): boolean {
  return Boolean(process.env.TERMBRIDGE_CACHE_STATS);
}
