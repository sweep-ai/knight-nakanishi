/* eslint-disable @typescript-eslint/no-explicit-any */
import { beforeAll, describe, expect, test } from "bun:test";

let handler: (req: unknown, res: unknown) => Promise<unknown>;
beforeAll(async () => {
  process.env.CAPI_TOKEN = "t";
  handler = (await import("../api/meta-capi.ts")).default as typeof handler;
});

function res() {
  const r: any = {};
  r.status = (c: number) => { r.statusCode = c; return r; };
  r.json = (b: unknown) => { r.body = b; return r; };
  r.end = () => r; r.setHeader = () => r;
  return r;
}

describe("server Lead relay keeps pixel/CAPI dedup", () => {
  test("Lead is forwarded to Meta with the browser's event_id unchanged", async () => {
    const sent: any[] = [];
    (globalThis as any).fetch = async (_u: string, init: { body: string }) => {
      sent.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ events_received: 1 }), { status: 200 });
    };
    const r = res();
    await handler({ method: "POST", headers: { "user-agent": "ua" }, body: {
      event_name: "Lead", event_id: "evt-123", event_time: Math.floor(Date.now() / 1000),
      event_source_url: "https://knightfit.io/", email: "a@b.com",
    } }, r);
    expect(r.statusCode).toBe(200);
    expect(sent[0].data[0]).toMatchObject({ event_name: "Lead", event_id: "evt-123", action_source: "website" });
  });
  test("non-production hosts never reach Meta", async () => {
    let n = 0;
    (globalThis as any).fetch = async () => { n++; return new Response("{}"); };
    const r = res();
    await handler({ method: "POST", headers: {}, body: { event_name: "Lead", event_id: "e", event_source_url: "https://x.vercel.app/" } }, r);
    expect(n).toBe(0);
    expect(r.body.skipped).toBe("non-production host");
  });
});
