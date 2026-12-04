// CloseLoop lead API (AI appointment setter that texts leads). Server-side only:
// LEAD_API_SECRET must never reach the browser.
// Files starting with "_" in /api are not deployed as their own functions.

export type CloseLoopScenario = "booked" | "not_booked";
export type CloseLoopPath = "/leads/inbound" | "/leads/event";

export type CloseLoopResult =
  | { skipped: true; reason: string }
  | { ok: boolean; status: number; data: unknown };

function leadApiConfig() {
  return {
    url: (process.env.LEAD_API_URL || "").trim().replace(/\/+$/, ""),
    secret: (process.env.LEAD_API_SECRET || "").trim(),
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * POST to CloseLoop with a 10s timeout. Retries once on network errors, 5xx, and the
 * "created concurrently" 409. Other 4xx are payload problems and are not retried.
 * Retries are safe: CloseLoop never sends a second opener for the same number.
 */
export async function closeLoopPost(
  path: CloseLoopPath,
  body: Record<string, unknown>,
  attempts = 2
): Promise<CloseLoopResult> {
  const { url, secret } = leadApiConfig();
  if (!url || !secret) return { skipped: true, reason: "LEAD_API_URL or LEAD_API_SECRET missing" };

  let last: CloseLoopResult = { ok: false, status: 0, data: { detail: "not attempted" } };
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) await sleep(2000);
    try {
      const res = await fetch(`${url}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Lead-Secret": secret },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      const data = await res.json().catch(() => ({}));
      last = { ok: res.ok, status: res.status, data };
      const detail = String((data as { detail?: unknown }).detail ?? "");
      const retryable = res.status >= 500 || (res.status === 409 && /concurrently/i.test(detail));
      if (res.ok || !retryable) break;
    } catch (error) {
      last = { ok: false, status: 0, data: { detail: error instanceof Error ? error.message : "network error" } };
    }
  }
  if (!("skipped" in last) && !last.ok) console.error("CloseLoop", path, last.status, JSON.stringify(last.data));
  return last;
}

/** Keep only non-empty string/number/boolean values (CloseLoop drops nested values anyway). */
export function flatFields(fields: Record<string, unknown>, maxLen: number): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === null || value === undefined) continue;
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") continue;
    const text = String(value).trim();
    if (!text) continue;
    out[key] = text.slice(0, maxLen);
  }
  return out;
}


// Shared with the quiz form, so the browser and server agree on what a valid number is.
export { toE164 } from "../src/lib/phone.js";

/** A CloseLoop call waiting for delivery. `key` makes re-sends of the same lead a no-op. */
export type CloseLoopJob = { path: CloseLoopPath; body: Record<string, unknown>; key: string };

export const CLOSELOOP_TOPIC = "closeloop-leads";
const RETENTION_SECONDS = 7 * 24 * 60 * 60;

/**
 * True when CloseLoop will never accept this call as sent (bad phone, bad payload), so
 * retrying cannot help. Network errors, timeouts, rate limits and 5xx are worth retrying.
 */
export function isPermanentFailure(result: CloseLoopResult): boolean {
  if ("skipped" in result) return true;
  if (result.ok || result.status === 0) return false;
  const detail = String((result.data as { detail?: unknown } | null)?.detail ?? "");
  if (result.status === 408 || result.status === 429) return false;
  if (result.status === 409 && /concurrently/i.test(detail)) return false;
  return result.status >= 400 && result.status < 500;
}

/**
 * Hand a CloseLoop call to the durable queue. The consumer (api/closeloop-deliver.ts) delivers
 * it with retries for up to 7 days, so a CloseLoop outage never loses a lead. If the queue
 * itself cannot be reached (or this is local dev), deliver directly as before.
 */
export async function enqueueCloseLoop(job: CloseLoopJob): Promise<
  { queued: true; messageId: string | null } | { queued: false; result: CloseLoopResult; queueError?: string }
> {
  if (process.env.VERCEL) {
    try {
      const { send } = await import("@vercel/queue");
      const { messageId } = await send(CLOSELOOP_TOPIC, job, {
        idempotencyKey: job.key.slice(0, 256),
        retentionSeconds: RETENTION_SECONDS,
      });
      return { queued: true, messageId };
    } catch (error) {
      const queueError = error instanceof Error ? error.message : String(error);
      console.error("CLOSELOOP_QUEUE_UNAVAILABLE falling back to direct delivery:", queueError);
      return { queued: false, result: await closeLoopPost(job.path, job.body), queueError };
    }
  }
  return { queued: false, result: await closeLoopPost(job.path, job.body) };
}

/**
 * True when the lead reached neither the queue nor CloseLoop and a retry could still work.
 * The API routes answer 503 then, so the browser outbox resends the request.
 */
export function needsClientRetry(outcome: unknown): boolean {
  if (!outcome || typeof outcome !== "object") return false;
  const o = outcome as { queued?: boolean; result?: CloseLoopResult; ok?: boolean; error?: string };
  if (o.queued === true) return false;
  if (o.result) return !("skipped" in o.result) && !o.result.ok && !isPermanentFailure(o.result);
  return o.ok === false && typeof o.error === "string"; // forwardCloseLoop threw
}
