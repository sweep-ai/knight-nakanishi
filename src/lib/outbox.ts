// Browser-side outbox for lead data. Each request is saved before it is sent and removed only
// once our server confirms it, so a dropped connection, a closed tab or a server error never loses
// a lead: it is retried while the page is open and again on the visitor's next visit.
// The server routes are idempotent (CloseLoop keys by phone, Sweep by idempotency key).

type OutboxItem = { key: string; url: string; body: unknown; createdAt: number; attempts: number };

const STORAGE_KEY = "lead_outbox";
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 45_000];

const inFlight = new Set<string>();

function read(): OutboxItem[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as OutboxItem[]) : [];
  } catch {
    return [];
  }
}

function write(items: OutboxItem[]) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
  } catch {
    // storage blocked or full: the in-page retries still run
  }
}

function update(key: string, change: (item: OutboxItem) => OutboxItem | null) {
  const next: OutboxItem[] = [];
  for (const item of read()) {
    if (item.key !== key) next.push(item);
    else {
      const changed = change(item);
      if (changed) next.push(changed);
    }
  }
  write(next);
}

/** One delivery attempt. True when the item is settled (delivered, or rejected as invalid). */
async function attempt(item: OutboxItem): Promise<boolean> {
  try {
    const res = await fetch(item.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(item.body),
      keepalive: true,
    });
    if (res.ok) return true;
    // 4xx other than timeout/rate limit means the payload itself is invalid: resending cannot help.
    if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
      console.error("outbox rejected:", item.url, res.status);
      return true;
    }
  } catch (error) {
    console.warn("outbox send failed, will retry:", item.url, error);
  }
  return false;
}

async function deliver(key: string, fallback?: OutboxItem) {
  if (inFlight.has(key)) return;
  inFlight.add(key);
  try {
    for (let i = 0; ; i++) {
      // Storage can be blocked (private mode); then the in-memory copy still gets retried.
      const item = read().find((entry) => entry.key === key) ?? fallback;
      if (!item) return;
      if (await attempt(item)) {
        update(key, () => null);
        return;
      }
      update(key, (entry) => ({ ...entry, attempts: entry.attempts + 1 }));
      if (i >= RETRY_DELAYS_MS.length) return; // left in storage for the next visit
      await new Promise((resolve) => window.setTimeout(resolve, RETRY_DELAYS_MS[i]));
    }
  } finally {
    inFlight.delete(key);
  }
}

/** Save a lead request and send it until our server confirms it. */
export function sendReliably(url: string, body: unknown, key: string) {
  const item: OutboxItem = { key, url, body, createdAt: Date.now(), attempts: 0 };
  write([...read().filter((entry) => entry.key !== key), item]);
  void deliver(key, item);
}

/** Resend anything a previous visit could not deliver. Call once on app start. */
export function flushOutbox() {
  const now = Date.now();
  const items = read();
  const fresh = items.filter((item) => now - item.createdAt < MAX_AGE_MS);
  if (fresh.length !== items.length) write(fresh);
  for (const item of fresh) void deliver(item.key, item);
}
