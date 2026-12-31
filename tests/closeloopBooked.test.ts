/* eslint-disable @typescript-eslint/no-explicit-any */
import { beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";

mock.module("../src/lib/phone.js", () => ({
  toE164: (p?: string) => (p && /^\+\d{8,15}$/.test(p.trim()) ? p.trim() : undefined),
}));

let handler: (req: unknown, res: unknown) => Promise<unknown>;
let lookupCalBooking: (uid: string) => Promise<any>;
type Call = { url: string; init: any; body: any };
let calls: Call[] = [];
let calResponse: () => Promise<Response>;
let logs: { level: string; args: unknown[] }[] = [];

beforeAll(async () => {
  process.env.LEAD_API_URL = "https://closeloop.test";
  process.env.LEAD_API_SECRET = "s";
  delete process.env.VERCEL;
  const mod = await import("../api/closeloop-booked.ts");
  handler = mod.default as typeof handler;
  lookupCalBooking = mod.lookupCalBooking;
});

beforeEach(() => {
  calls = [];
  logs = [];
  delete process.env.CAL_API_KEY;
  calResponse = async () => Response.json({ status: "success", data: { start: "2026-12-18T17:00:00.000Z", end: "2026-12-18T18:00:00.000Z", status: "accepted" } });
  (globalThis as any).fetch = async (url: string, init: any = {}) => {
    calls.push({ url, init, body: init.body ? JSON.parse(init.body) : undefined });
    if (url.startsWith("https://api.cal.com/")) return calResponse();
    return Response.json({ status: "switched" });
  };
  console.log = (...args: unknown[]) => logs.push({ level: "log", args });
  console.error = (...args: unknown[]) => logs.push({ level: "error", args });
});

function res() {
  const r: any = {};
  r.status = (c: number) => { r.statusCode = c; return r; };
  r.json = (b: unknown) => { r.body = b; return r; };
  return r;
}
const send = async (body: Record<string, unknown>) => {
  const r = res();
  await handler({ method: "POST", body: { name: "Ana Cruz", phone: "+14155550123", timezone: "America/Los_Angeles", ...body } }, r);
  return r;
};
const closeLoop = () => calls.find((c) => c.url.startsWith("https://closeloop.test"))!;
const calCalls = () => calls.filter((c) => c.url.startsWith("https://api.cal.com/"));
const has = (tag: string) => logs.some((l) => l.args[0] === tag);

describe("closeloop-booked always carries the call time when it can be found", () => {
  test("time from the browser is used as is; Cal is not called", async () => {
    const r = await send({ callStart: "2026-12-18T17:00:00.000Z", callEnd: "2026-12-18T18:00:00.000Z", bookingUid: "abc" });
    expect(r.statusCode).toBe(200);
    expect(closeLoop().body.context).toMatchObject({ call_start: "2026-12-18T17:00:00.000Z", call_end: "2026-12-18T18:00:00.000Z" });
    expect(calCalls()).toHaveLength(0);
    expect(has("CLOSELOOP_BOOKED_NO_CALL_TIME")).toBe(false);
  });

  test("blank time + booking uid: recovered from Cal and sent to CloseLoop", async () => {
    const r = await send({ bookingUid: "abc123" });
    expect(r.statusCode).toBe(200);
    expect(calCalls()[0].url).toBe("https://api.cal.com/v2/bookings/abc123");
    expect(calCalls()[0].init.headers["cal-api-version"]).toBe("2026-02-25");
    expect(calCalls()[0].init.headers.Authorization).toBeUndefined();
    expect(closeLoop().body.context).toMatchObject({ call_start: "2026-12-18T17:00:00.000Z", call_end: "2026-12-18T18:00:00.000Z" });
    expect(has("CALL_TIME_RECOVERED_FROM_CAL")).toBe(true);
    expect(has("CLOSELOOP_BOOKED_NO_CALL_TIME")).toBe(false);
  });

  test("CAL_API_KEY is sent when set", async () => {
    process.env.CAL_API_KEY = "cal_test";
    await send({ bookingUid: "abc123" });
    expect(calCalls()[0].init.headers.Authorization).toBe("Bearer cal_test");
  });

  test.each([
    ["Cal 401", async () => new Response("{}", { status: 401 })],
    ["Cal 404", async () => new Response("{}", { status: 404 })],
    ["Cal network error", async () => { throw new Error("ECONNRESET"); }],
    ["Cal bad JSON", async () => new Response("not json", { status: 200 })],
    ["Cal no start", async () => Response.json({ data: { status: "accepted" } })],
    ["Cal cancelled", async () => Response.json({ data: { start: "2026-12-18T17:00:00Z", status: "cancelled" } })],
  ])("%s: still marks booked, logs a clear error", async (_name, resp) => {
    calResponse = resp as any;
    const r = await send({ bookingUid: "abc123" });
    expect(r.statusCode).toBe(200);
    expect(closeLoop().body.scenario).toBe("booked");
    expect(closeLoop().body.context.call_start).toBeUndefined();
    expect(has("CALL_TIME_LOOKUP_FAILED")).toBe(true);
    expect(has("CLOSELOOP_BOOKED_NO_CALL_TIME")).toBe(true);
  });

  test("no time and no uid: booked, error logged, Cal not called", async () => {
    await send({});
    expect(calCalls()).toHaveLength(0);
    expect(has("CLOSELOOP_BOOKED_NO_CALL_TIME")).toBe(true);
    expect(closeLoop().body.scenario).toBe("booked");
  });

  test("a malformed uid is never sent to Cal (no path tricks)", async () => {
    for (const bookingUid of ["../admin", "a/b", "x y", "", "x".repeat(200)]) {
      calls = [];
      await send({ bookingUid });
      expect(calCalls()).toHaveLength(0);
    }
  });

  test("junk callStart is treated as missing and recovered", async () => {
    await send({ callStart: "undefined", bookingUid: "abc123" });
    expect(closeLoop().body.context.call_start).toBe("2026-12-18T17:00:00.000Z");
  });

  test("recurring booking: earliest live occurrence is used", async () => {
    calResponse = async () => Response.json({ data: [
      { start: "2026-12-25T17:00:00Z", end: "2026-12-25T18:00:00Z", status: "accepted" },
      { start: "2026-12-11T17:00:00Z", status: "cancelled" },
      { start: "2026-12-18T17:00:00Z", end: "2026-12-18T18:00:00Z", status: "accepted" },
    ] });
    const r = await lookupCalBooking("abc");
    expect(r).toEqual({ ok: true, start: "2026-12-18T17:00:00.000Z", end: "2026-12-18T18:00:00.000Z" });
  });

  test("logs show only the last 4 digits of the phone", async () => {
    await send({});
    const text = JSON.stringify(logs.filter((l) => l.level === "error"));
    expect(text).not.toContain("4155550123");
    expect(text).toContain("0123");
  });

  test("CloseLoop outage asks the browser to resend (unchanged)", async () => {
    (globalThis as any).fetch = async (url: string, init: any = {}) => {
      calls.push({ url, init, body: init.body ? JSON.parse(init.body) : undefined });
      return new Response("{}", { status: 503 });
    };
    const r = await send({ callStart: "2026-12-18T17:00:00Z" });
    expect(r.statusCode).toBe(503);
  }, 10_000);

  test("bad requests are unchanged", async () => {
    let r = res(); await handler({ method: "GET" }, r); expect(r.statusCode).toBe(405);
    r = res(); await handler({ method: "POST", body: "{x" }, r); expect(r.statusCode).toBe(400);
    r = await send({ phone: "123" }); expect(r.statusCode).toBe(400);
  });

  test("50 bookings at once each get their own call time", async () => {
    (globalThis as any).fetch = async (url: string, init: any = {}) => {
      calls.push({ url, init, body: init.body ? JSON.parse(init.body) : undefined });
      await new Promise((r) => setTimeout(r, Math.random() * 5));
      if (url.startsWith("https://api.cal.com/")) {
        const n = Number(url.split("uid")[1]);
        return Response.json({ data: { start: `2026-12-${String(10 + (n % 18)).padStart(2, "0")}T17:00:00Z`, status: "accepted" } });
      }
      return Response.json({ status: "switched" });
    };
    await Promise.all(Array.from({ length: 50 }, (_, i) =>
      send({ phone: `+1415555${String(i).padStart(4, "0")}`, bookingUid: `uid${i}`, ...(i % 2 ? { callStart: `2026-11-${String(1 + (i % 28)).padStart(2, "0")}T15:00:00Z` } : {}) })));
    for (let i = 0; i < 50; i++) {
      const cl = calls.find((c) => c.url.startsWith("https://closeloop.test") && c.body.phone === `+1415555${String(i).padStart(4, "0")}`)!;
      const want = i % 2 ? `2026-11-${String(1 + (i % 28)).padStart(2, "0")}T15:00:00.000Z` : `2026-12-${String(10 + (i % 18)).padStart(2, "0")}T17:00:00.000Z`;
      expect(cl.body.context.call_start).toBe(want);
    }
  });
});
