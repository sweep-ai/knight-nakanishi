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

describe("server Schedule: matched, sent to Meta once per event id", () => {
  const capi = async () => (await import("../api/meta-capi.ts")) as any;
  const now = () => Math.floor(Date.now() / 1000);
  const body = (id: string, extra: Record<string, unknown> = {}) => ({
    event_name: "Schedule", event_id: id, event_time: now(), event_source_url: "https://www.knightfit.io/",
    email: "Ana@Example.com", phone: "15551234567", first_name: "ana", last_name: "cruz",
    fbc: "fb.1.1700000000000.CLICK", fbp: "fb.1.1700000000000.111", external_id: "visitor_1", ...extra,
  });
  const req = (b: unknown, ip = "203.0.113.9") => ({ method: "POST", headers: { "user-agent": "Mozilla/5.0 test", "x-forwarded-for": `${ip}, 10.0.0.1` }, body: b });

  test("Schedule reaches Meta with hashed email/phone/name, fbc, fbp, IP, UA and the same event id", async () => {
    (await capi()).resetDelivered();
    const sent: any[] = [];
    (globalThis as any).fetch = async (_u: string, init: { body: string }) => { sent.push(JSON.parse(init.body)); return new Response(JSON.stringify({ events_received: 1 }), { status: 200 }); };
    const r = res();
    await handler(req(body("schedule_s1")), r);
    expect(r.statusCode).toBe(200);
    const ev = sent[0].data[0];
    expect(ev).toMatchObject({ event_name: "Schedule", event_id: "schedule_s1", action_source: "website" });
    const { createHash } = await import("crypto");
    const h = (v: string) => createHash("sha256").update(v).digest("hex");
    expect(ev.user_data).toMatchObject({
      em: h("ana@example.com"), ph: h("15551234567"), fn: h("ana"), ln: h("cruz"), external_id: h("visitor_1"),
      fbc: "fb.1.1700000000000.CLICK", fbp: "fb.1.1700000000000.111",
      client_ip_address: "203.0.113.9", client_user_agent: "Mozilla/5.0 test",
    });
    expect(JSON.stringify(ev)).not.toContain("ana@example.com");
  });

  test("the same event id sent again (retry, double fire) is not sent to Meta a second time", async () => {
    (await capi()).resetDelivered();
    let n = 0;
    (globalThis as any).fetch = async () => { n++; return new Response(JSON.stringify({ events_received: 1 }), { status: 200 }); };
    const a = res(); const b = res();
    await handler(req(body("schedule_dup")), a);
    await handler(req(body("schedule_dup")), b);
    expect(n).toBe(1);
    expect(a.statusCode).toBe(200);
    expect(b.statusCode).toBe(200);
    expect(b.body.duplicate).toBe(true);
  });

  test("20 identical requests at the same moment: one Meta call", async () => {
    (await capi()).resetDelivered();
    let n = 0;
    (globalThis as any).fetch = async () => { n++; await new Promise((r) => setTimeout(r, 20)); return new Response(JSON.stringify({ events_received: 1 }), { status: 200 }); };
    const rs = Array.from({ length: 20 }, () => res());
    await Promise.all(rs.map((r) => handler(req(body("schedule_race")), r)));
    expect(n).toBe(1);
    expect(rs.every((r) => r.statusCode === 200)).toBe(true);
  });

  test("100 different bookings at the same moment: 100 Meta calls, each with its own id and details", async () => {
    (await capi()).resetDelivered();
    const sent: any[] = [];
    (globalThis as any).fetch = async (_u: string, init: { body: string }) => { sent.push(JSON.parse(init.body).data[0]); await new Promise((r) => setTimeout(r, 5)); return new Response(JSON.stringify({ events_received: 1 }), { status: 200 }); };
    const rs = Array.from({ length: 100 }, () => res());
    await Promise.all(rs.map((r, i) => handler(req(body(`schedule_b${i}`, { email: `p${i}@x.com` }), `198.51.100.${i}`), r)));
    expect(sent).toHaveLength(100);
    expect(new Set(sent.map((e) => e.event_id)).size).toBe(100);
    const { createHash } = await import("crypto");
    for (const e of sent) {
      const i = Number(e.event_id.replace("schedule_b", ""));
      expect(e.user_data.em).toBe(createHash("sha256").update(`p${i}@x.com`).digest("hex"));
      expect(e.user_data.client_ip_address).toBe(`198.51.100.${i}`);
    }
  });

  test("a Meta error returns 502 (browser retries) and the retry is sent, not swallowed", async () => {
    (await capi()).resetDelivered();
    const statuses = [500, 200];
    let n = 0;
    (globalThis as any).fetch = async () => { n++; return new Response(JSON.stringify({ events_received: 1 }), { status: statuses.shift()! }); };
    const a = res(); const b = res();
    await handler(req(body("schedule_err")), a);
    await handler(req(body("schedule_err")), b);
    expect(a.statusCode).toBe(502);
    expect(b.statusCode).toBe(200);
    expect(n).toBe(2);
  });

  test("a network failure to Meta returns 502 and is retried later", async () => {
    (await capi()).resetDelivered();
    let n = 0;
    (globalThis as any).fetch = async () => { n++; if (n === 1) throw new Error("ECONNRESET"); return new Response("{}", { status: 200 }); };
    const a = res(); const b = res();
    await handler(req(body("schedule_net")), a);
    await handler(req(body("schedule_net")), b);
    expect([a.statusCode, b.statusCode]).toEqual([502, 200]);
  });

  test("Lead and Schedule with the same id are separate events", async () => {
    (await capi()).resetDelivered();
    let n = 0;
    (globalThis as any).fetch = async () => { n++; return new Response("{}", { status: 200 }); };
    await handler(req(body("same-id")), res());
    await handler(req(body("same-id", { event_name: "Lead" })), res());
    expect(n).toBe(2);
  });

  test("preview, localhost and look-alike hosts never reach Meta", async () => {
    (await capi()).resetDelivered();
    let n = 0;
    (globalThis as any).fetch = async () => { n++; return new Response("{}"); };
    for (const url of ["http://localhost:5173/", "https://knight-nakanishi.vercel.app/", "https://knightfit.io.evil.com/", "not a url"]) {
      const r = res();
      await handler(req(body("schedule_dev", { event_source_url: url })), r);
      expect(r.statusCode).toBe(200);
    }
    expect(n).toBe(0);
  });

  test("missing event id, unknown event name or bad JSON is rejected with 400", async () => {
    (await capi()).resetDelivered();
    (globalThis as any).fetch = async () => { throw new Error("should not be called"); };
    for (const b of [body(""), body("x", { event_name: "Purchase" }), "{not json"]) {
      const r = res();
      await handler(req(b), r);
      expect(r.statusCode).toBe(400);
    }
  });

  test("an event time older than 7 days or in the future is sent as now", async () => {
    (await capi()).resetDelivered();
    const sent: any[] = [];
    (globalThis as any).fetch = async (_u: string, init: { body: string }) => { sent.push(JSON.parse(init.body).data[0]); return new Response("{}", { status: 200 }); };
    await handler(req(body("schedule_old", { event_time: now() - 8 * 86400 })), res());
    await handler(req(body("schedule_future", { event_time: now() + 3600 })), res());
    for (const e of sent) expect(Math.abs(e.event_time - now())).toBeLessThan(5);
  });
});

describe("server relay edges", () => {
  const capi = async () => (await import("../api/meta-capi.ts")) as any;
  const ok = () => new Response("{}", { status: 200 });
  const ev = (id: string) => ({ method: "POST", headers: {}, body: { event_name: "Schedule", event_id: id, event_source_url: "https://knightfit.io/" } });

  test("OPTIONS preflight 204, GET 405, missing token 500", async () => {
    const a = res(); await handler({ method: "OPTIONS", headers: {} }, a); expect(a.statusCode).toBe(204);
    const b = res(); await handler({ method: "GET", headers: {} }, b); expect(b.statusCode).toBe(405);
    process.env.CAPI_TOKEN = "";
    const c = res(); await handler(ev("no-token"), c); expect(c.statusCode).toBe(500);
    process.env.CAPI_TOKEN = "t";
  });

  test("an id remembered over 48 hours ago is forgotten (Meta's own dedup window)", async () => {
    (await capi()).resetDelivered();
    let n = 0;
    (globalThis as any).fetch = async () => { n++; return ok(); };
    const realNow = Date.now;
    await handler(ev("schedule_ttl"), res());
    Date.now = () => realNow() + 49 * 3600 * 1000;
    try { await handler(ev("schedule_ttl"), res()); } finally { Date.now = realNow; }
    expect(n).toBe(2);
  });

  test("memory stays bounded: the oldest ids are dropped past 5,000", async () => {
    (await capi()).resetDelivered();
    let n = 0;
    (globalThis as any).fetch = async () => { n++; return ok(); };
    for (let i = 0; i <= 5000; i++) await handler(ev(`schedule_cap${i}`), res());
    expect(n).toBe(5001);
    await handler(ev("schedule_cap5000"), res()); // newest still remembered
    expect(n).toBe(5001);
    await handler(ev("schedule_cap0"), res()); // oldest was dropped
    expect(n).toBe(5002);
  });
});
