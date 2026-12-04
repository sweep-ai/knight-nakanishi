import { QueueClient } from "@vercel/queue";
import { closeLoopPost, isPermanentFailure, type CloseLoopJob } from "./_closeloop.js";

// Queue consumer for the "closeloop-leads" topic (registered in vercel.json). Every quiz submit and
// booking is delivered to CloseLoop from here, so a CloseLoop outage or timeout only delays a lead:
// the message is retried with backoff until CloseLoop accepts it, for up to 7 days.
// Delivery is at-least-once. That is safe: CloseLoop keys leads by phone and never sends a second opener.

class PermanentFailure extends Error {}

const queue = new QueueClient();

export default queue.handleNodeCallback(
  async (message, metadata) => {
    const job = message as CloseLoopJob;
    // One attempt per delivery; the queue owns the retries.
    const result = await closeLoopPost(job.path, job.body, 1);
    const tag = `${job.path} ${job.key} delivery ${metadata.deliveryCount}`;

    if (!("skipped" in result) && result.ok) {
      console.log("closeloop-deliver ok", tag, JSON.stringify(result.data));
      return;
    }
    if (isPermanentFailure(result)) {
      // CloseLoop rejected the lead itself (or it is not configured): retrying cannot fix it.
      console.error("CLOSELOOP_DELIVERY_REJECTED", tag, JSON.stringify(result));
      throw new PermanentFailure(JSON.stringify(result));
    }
    if (metadata.deliveryCount === 5) {
      // About 8 minutes of failures: surface it once while the queue keeps retrying.
      console.error("CLOSELOOP_DELIVERY_DELAYED", tag, JSON.stringify(result));
    }
    throw new Error(`CloseLoop not accepted: ${JSON.stringify(result)}`);
  },
  {
    retry: (error, metadata) => {
      if (error instanceof PermanentFailure) return { acknowledge: true };
      // 30s, 1m, 2m, 4m ... capped at 1h, until CloseLoop accepts or the message expires.
      return { afterSeconds: Math.min(3600, 30 * 2 ** Math.max(0, metadata.deliveryCount - 1)) };
    },
  }
);
