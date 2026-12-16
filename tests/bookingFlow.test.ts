/* eslint-disable @typescript-eslint/no-explicit-any */
// End to end, all mocked: Cal's two messages -> collector -> hand-off (pixel + outbox) ->
// the real /api/meta-capi and /api/closeloop-booked handlers -> mocked Meta, Cal and CloseLoop.
import { beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";

mock.module("../src/lib/phone.js", () => ({
  toE164: (p?: string) => {
    const d = (p || "").replace(/\D/g, "");
    return d.length === 10 ? `+1${d}` : d.length >= 11 ? `+${d}` : undefined;
  },
}));

import { BOOKING_WAIT_MS, createBookingCollector, type CalBooking } from "../src/lib/calBooking";
import { handOffBooking } from "../src/lib/bookingHandoff";

let bookedHandler: (req: any, res: any) => Promise<unknown>;
let capiHandler: (req: any, res: any) => Promise<unknown>;

class MemStorage {
  map = new Map<string, string>();
  getItem(k: string) { return this.map.has(k) ? this.map.get(k)! : null; }
  setItem(k: string, v: string) { this.map.set(k, String(v)); }
  removeItem(k: string) { this.map.delete(k); }
}
type Visitor = { session: MemStorage; local: MemStorage; fbq: unknown[][] };

// What reached each outside service.
let meta: any[] = [];          // Graph API payloads (server Schedule)
let closeLoop: any[] = [];     // CloseLoop /leads/event bodies
let calLookups: string[] = []; // Cal API booking lookups
let calBookings: Record<string, { start: string; end: string } | "fail"> = {};
let errors: unknown[][] = [];

function res() {
  const r: any = { statusCode: 200, body: undefined };
  r.status = (c: number) => { r.statusCode = c; return r; };
  r.json = (b: unknown) => { r.body = b; return r; };
  r.end = () => r; r.setHeader = () => r;
  return r;
}

async function router(url: string, init: any = {}): Promise<Response> {
  if (url === "/api/meta-capi" || url === "/api/closeloop-booked") {
    const r = res();
    const h = url === "/api/meta-capi" ? capiHandler : bookedHandler;
    await h({ method: "POST", body: JSON.parse(init.body), headers: { "user-agent": "test", "x-forwarded-for": "8.8.8.8" } }, r);
    return new Response(JSON.stringify(r.body ?? {}), { status: r.statusCode });
  }
  if (url.startsWith("https://graph.facebook.com/")) {
    meta.push(...JSON.parse(init.body).data);
    return Response.json({ events_received: 1 });
  }
  if (url.startsWith("https://api.cal.com/v2/bookings/")) {
    const uid = decodeURIComponent(url.split("/").pop()!);
    calLookups.push(uid);
    const b = calBookings[uid];
    if (!b || b === "fail") return new Response("{}", { status: 404 });
    return Response.json({ status: "success", data: { start: b.start, end: b.end, status: "accepted" } });
  }
  if (url.startsWith("https://closeloop.test")) {
    closeLoop.push(JSON.parse(init.body));
    return Response.json({ status: "switched" });
  }
  throw new Error(`unexpected fetch ${url}`);
}

function use(v: Visitor) {
  const g = globalThis as any;
  g.sessionStorage = v.session;
  g.localStorage = v.local;
  g.document = { cookie: "_fbp=fb.1.1700000000000.111" };
  g.window = {
    location: { hostname: "www.knightfit.io", search: "", href: "https://www.knightfit.io/" },
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (h: any) => clearTimeout(h),
    fbq: (...args: unknown[]) => v.fbq.push(args),
  };
}
const newVisitor = (): Visitor => ({ session: new MemStorage(), local: new MemStorage(), fbq: [] });
const settle = (ms = 80) => new Promise((r) => setTimeout(r, ms));

const v2 = (uid: string, start: string, end: string) => ({ uid, title: "Gameplan", startTime: start, endTime: end, status: "ACCEPTED", paymentRequired: false });
const legacy = (start: string, minutes = 60) => ({ confirmed: true, eventType: { id: 1 }, date: start, duration: minutes, organizer: { name: "Knight" } });

/** One visitor books: Cal's messages arrive in the given order and gaps, then the real flow runs. */
async function book(v: Visitor, applicant: any, msgs: { data: unknown; afterMs: number }[]) {
  use(v);
  let routed: CalBooking | undefined;
  let result: ReturnType<typeof handOffBooking> | undefined;
  const collector = createBookingCollector((b) => {
    use(v);
    routed = b;
    result = handOffBooking(b, applicant, "America/Los_Angeles");
  }, { setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: (h) => clearTimeout(h as any) });
  for (const m of msgs) {
    await new Promise((r) => setTimeout(r, m.afterMs));
    use(v);
    collector.receive(m.data);
  }
  await new Promise((r) => setTimeout(r, BOOKING_WAIT_MS + 100));
  await settle();
  return { routed, result };
}

beforeAll(async () => {
  process.env.LEAD_API_URL = "https://closeloop.test";
  process.env.LEAD_API_SECRET = "s";
  process.env.CAPI_TOKEN = "t";
  delete process.env.VERCEL;
  delete process.env.CAL_API_KEY;
  bookedHandler = (await import("../api/closeloop-booked.ts")).default as any;
  capiHandler = (await import("../api/meta-capi.ts")).default as any;
});

beforeEach(() => {
  meta = []; closeLoop = []; calLookups = []; calBookings = {}; errors = [];
  (globalThis as any).fetch = router;
  console.log = () => {};
  console.warn = () => {};
  console.error = (...a: unknown[]) => { errors.push(a); };
});

const ana = { name: "Ana Cruz", email: "ana@x.com", phone: "+14155550100" };
const START = "2026-12-18T17:00:00.000Z";
const END = "2026-12-18T18:00:00.000Z";

describe("end to end: one booking", () => {
  test.each([
    // Each case is its own page load, so each uses its own booking (the page remembers sent bookings).
    ["old message, then V2 300ms later", "bkA1", [{ data: legacy(START), afterMs: 0 }, { data: v2("bkA1", START, END), afterMs: 300 }]],
    ["V2, then old message", "bkA2", [{ data: v2("bkA2", START, END), afterMs: 0 }, { data: legacy(START), afterMs: 50 }]],
    ["V2 only", "bkA3", [{ data: v2("bkA3", START, END), afterMs: 0 }]],
  ])("%s: CloseLoop gets the call time; Meta gets one Schedule with Cal's id", async (_n, uid, msgs) => {
    const v = newVisitor();
    const { result } = await book(v, ana, msgs as any);
    const id = `schedule_${uid}`;
    expect(result!.scheduleEventId).toBe(id);
    // Browser pixel: one Schedule with the same event id.
    const px = v.fbq.filter((a) => a[0] === "track" && a[1] === "Schedule");
    expect(px).toHaveLength(1);
    expect((px[0][3] as any).eventID).toBe(id);
    // Server Schedule reached Meta once with the same id (dedup pair).
    expect(meta.filter((e) => e.event_name === "Schedule").map((e) => e.event_id)).toEqual([id]);
    // CloseLoop: booked, with the call time, once. Cal not needed.
    expect(closeLoop).toHaveLength(1);
    expect(closeLoop[0]).toMatchObject({ phone: "+14155550100", scenario: "booked", context: { call_start: START, call_end: END } });
    expect(calLookups).toEqual([]);
    expect(errors.filter((e) => e[0] === "CLOSELOOP_BOOKED_NO_CALL_TIME")).toHaveLength(0);
  }, 10_000);

  test("V2 arrives late (after the 1.5s wait): time from the old message still reaches CloseLoop", async () => {
    const v = newVisitor();
    const { routed } = await book(v, ana, [{ data: legacy(START), afterMs: 0 }]);
    expect(routed).toEqual({ startTime: START, endTime: END });
    expect(closeLoop[0].context).toMatchObject({ call_start: START, call_end: END });
    // No uid -> stable fallback id from phone + start; still one pixel + one server event.
    const ids = meta.map((e) => e.event_id);
    expect(ids).toHaveLength(1);
    expect(ids[0]).toMatch(/^schedule_/);
    expect((v.fbq.find((a) => a[1] === "Schedule")![3] as any).eventID).toBe(ids[0]);
  }, 10_000);

  test("browser has only the uid: server recovers the time from Cal", async () => {
    calBookings.bkB2 = { start: START, end: END };
    const v = newVisitor();
    await book(v, ana, [{ data: { uid: "bkB2" }, afterMs: 0 }]);
    expect(calLookups).toEqual(["bkB2"]);
    expect(closeLoop[0].context).toMatchObject({ call_start: START, call_end: END });
    expect(meta[0].event_id).toBe("schedule_bkB2");
  }, 10_000);

  test("nothing usable anywhere: lead still marked booked, alert logged, nothing hangs", async () => {
    calBookings.bkC3 = "fail";
    const v = newVisitor();
    const { routed } = await book(v, ana, [{ data: { uid: "bkC3" }, afterMs: 0 }]);
    expect(routed).toEqual({ uid: "bkC3" });
    expect(closeLoop[0].scenario).toBe("booked");
    expect(closeLoop[0].context.call_start).toBeUndefined();
    expect(errors.some((e) => e[0] === "CALL_TIME_LOOKUP_FAILED" && String(e[1]).includes("no CAL_API_KEY"))).toBe(true);
    expect(errors.some((e) => e[0] === "CLOSELOOP_BOOKED_NO_CALL_TIME")).toBe(true);
  }, 10_000);

  test("no phone saved: Schedule still sent, no CloseLoop call", async () => {
    const v = newVisitor();
    const { result } = await book(v, { name: "No Phone", email: "np@x.com" }, [{ data: v2("bkD4", START, END), afterMs: 0 }]);
    expect(result!.closeLoopSent).toBe(false);
    expect(closeLoop).toHaveLength(0);
    expect(meta).toHaveLength(1);
  }, 10_000);
});

describe("end to end at scale", () => {
  test("120 visitors booking at once, random message order and timing: every time and id stays with its own lead", async () => {
    const N = 120;
    const visitors = Array.from({ length: N }, newVisitor);
    const plan = visitors.map((_, i) => {
      const start = new Date(Date.UTC(2026, 11, 17 + (i % 10), 14 + (i % 8), (i * 7) % 60)).toISOString();
      const end = new Date(Date.parse(start) + 3600_000).toISOString();
      const uid = `bk${i}x`;
      const phone = `+1415555${String(i).padStart(4, "0")}`;
      const kind = i % 4; // 0: legacy->V2, 1: V2->legacy, 2: V2 only, 3: uid only (server lookup)
      if (kind === 3) calBookings[uid] = { start, end };
      const msgs =
        kind === 0 ? [{ data: legacy(start), afterMs: (i * 13) % 40 }, { data: v2(uid, start, end), afterMs: (i * 29) % 400 }]
        : kind === 1 ? [{ data: v2(uid, start, end), afterMs: (i * 11) % 40 }, { data: legacy(start), afterMs: 5 }]
        : kind === 2 ? [{ data: v2(uid, start, end), afterMs: (i * 17) % 40 }]
        : [{ data: { uid }, afterMs: (i * 7) % 40 }];
      return { start, end, uid, phone, kind, msgs };
    });
    await Promise.all(visitors.map((v, i) =>
      book(v, { name: `Lead ${i}`, email: `l${i}@x.com`, phone: plan[i].phone }, plan[i].msgs as any)));
    await settle(300);

    // Every lead reached CloseLoop exactly once, booked, with its own call time.
    expect(closeLoop).toHaveLength(N);
    for (const p of plan) {
      const mine = closeLoop.filter((c) => c.phone === p.phone);
      expect(mine).toHaveLength(1);
      expect(mine[0].context.call_start).toBe(p.start);
      expect(mine[0].context.call_end).toBe(p.end);
    }
    // Meta got exactly one Schedule per booking, ids = Cal uids, no duplicates or swaps.
    const ids = meta.map((e) => e.event_id).sort();
    expect(ids).toEqual(plan.map((p) => `schedule_${p.uid}`).sort());
    // Each browser fired its own pixel Schedule with its own id.
    visitors.forEach((v, i) => {
      const px = v.fbq.filter((a) => a[1] === "Schedule");
      expect(px).toHaveLength(1);
      expect((px[0][3] as any).eventID).toBe(`schedule_${plan[i].uid}`);
    });
    // Cal was only asked for the bookings whose browser had no time.
    expect(calLookups.sort()).toEqual(plan.filter((p) => p.kind === 3).map((p) => p.uid).sort());
    expect(errors.filter((e) => e[0] === "CLOSELOOP_BOOKED_NO_CALL_TIME")).toHaveLength(0);
  }, 30_000);
});

describe("hand-off never throws", () => {
  test("a failing pixel or outbox is caught and logged; the visitor still moves on", async () => {
    const v = newVisitor(); use(v);
    (globalThis as any).window.fbq = () => { throw new Error("pixel blocked"); };
    (globalThis as any).localStorage = { getItem() { throw new Error("blocked"); }, setItem() { throw new Error("blocked"); }, removeItem() {} };
    (globalThis as any).sessionStorage = (globalThis as any).localStorage;
    expect(() => handOffBooking({ uid: "bkE5", startTime: START }, ana, "UTC")).not.toThrow();
    await settle();
  });
});
