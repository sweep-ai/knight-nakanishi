/* eslint-disable @typescript-eslint/no-explicit-any */
import { beforeEach, describe, expect, test } from "bun:test";
import {
  captureClickId,
  currentClickId,
  replayMeta,
  reportLead,
  reportSchedule,
  scheduleEventId,
} from "../src/lib/metaPixel";
import { flushOutbox } from "../src/lib/outbox";
import { externalPostBookingUrl } from "../src/lib/postBooking";

class MemStorage {
  map = new Map<string, string>();
  blocked = false;
  getItem(k: string) { if (this.blocked) throw new Error("blocked"); return this.map.has(k) ? this.map.get(k)! : null; }
  setItem(k: string, v: string) { if (this.blocked) throw new Error("blocked"); this.map.set(k, String(v)); }
  removeItem(k: string) { if (this.blocked) throw new Error("blocked"); this.map.delete(k); }
  clear() { this.map.clear(); }
}

type Browser = {
  session: MemStorage; local: MemStorage; cookies: Map<string, string>; cookiesBlocked: boolean;
  fbq: unknown[][]; capi: any[]; host: string; search: string; capiStatus: number[];
};

function newBrowser(opts: Partial<Pick<Browser, "host" | "search">> = {}): Browser {
  return {
    session: new MemStorage(), local: new MemStorage(),
    cookies: new Map([["_fbp", "fb.1.1700000000000.111"]]), cookiesBlocked: false,
    fbq: [], capi: [], host: opts.host ?? "www.knightfit.io", search: opts.search ?? "", capiStatus: [],
  };
}

/** Point the modules' browser globals at one simulated visitor (a new tab keeps localStorage + cookies). */
function use(b: Browser) {
  const g = globalThis as any;
  g.sessionStorage = b.session;
  g.localStorage = b.local;
  g.document = {
    get cookie() {
      return b.cookiesBlocked ? "" : [...b.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    },
    set cookie(v: string) {
      if (b.cookiesBlocked) return;
      const [pair] = v.split(";");
      const i = pair.indexOf("=");
      b.cookies.set(pair.slice(0, i), pair.slice(i + 1));
    },
  };
  g.window = {
    location: { hostname: b.host, search: b.search, href: `https://${b.host}/${b.search}` },
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, Math.min(ms, 5)),
    fbq: (...args: unknown[]) => b.fbq.push(args),
  };
  g.fetch = async (url: string, init: { body: string }) => {
    if (url === "/api/meta-capi") {
      const status = b.capiStatus.length ? b.capiStatus.shift()! : 200;
      b.capi.push({ ...JSON.parse(init.body), _status: status });
      return new Response("{}", { status });
    }
    return new Response("{}");
  };
}

const flush = () => new Promise((r) => setTimeout(r, 60));
const schedules = (b: Browser) => b.fbq.filter((a) => a[0] === "track" && a[1] === "Schedule");
const delivered = (b: Browser) => b.capi.filter((c) => c._status === 200);
const lead = { email: " Ana@Example.COM ", phone: "(555) 123-4567", name: "Ana Maria Cruz" };
const booking = (uid: string) => ({ uid, startTime: "2026-12-20T18:00:00Z" });

beforeEach(() => {
  use(newBrowser());
});

describe("reportSchedule: one Schedule per booking, pixel + server with one event id", () => {
  test("pixel and server get the same event id, built from Cal's booking uid", async () => {
    const b = newBrowser({ search: "?fbclid=CLICK1" }); use(b);
    captureClickId();
    const id = reportSchedule(booking("abc123"), lead);
    await flush();
    expect(id).toBe("schedule_abc123");
    expect(schedules(b)).toHaveLength(1);
    expect((schedules(b)[0][3] as any).eventID).toBe(id);
    expect(b.capi).toHaveLength(1);
    expect(b.capi[0]).toMatchObject({
      event_name: "Schedule", event_id: id, email: "ana@example.com", phone: "15551234567",
      first_name: "ana", last_name: "mariacruz", fbp: "fb.1.1700000000000.111",
    });
    expect(b.capi[0].fbc).toMatch(/^fb\.1\.\d+\.CLICK1$/);
    expect(typeof b.capi[0].external_id).toBe("string");
    expect(b.capi[0].event_source_url).toContain("knightfit.io");
  });

  test("advanced matching on the pixel carries email and phone before the Schedule fires", async () => {
    const b = newBrowser(); use(b);
    reportSchedule(booking("u1"), lead);
    const initIdx = b.fbq.findIndex((a) => a[0] === "init");
    const trackIdx = b.fbq.findIndex((a) => a[0] === "track");
    expect(initIdx).toBeGreaterThanOrEqual(0);
    expect(initIdx).toBeLessThan(trackIdx);
    expect(b.fbq[initIdx][2]).toMatchObject({ em: "ana@example.com", ph: "15551234567", fn: "ana" });
  });

  test("both Cal success events (V2 and legacy) for one booking send once", async () => {
    const b = newBrowser(); use(b);
    const a = reportSchedule(booking("same"), lead);
    const c = reportSchedule(booking("same"), lead);
    await flush();
    expect(a).toBe(c);
    expect(schedules(b)).toHaveLength(1);
    expect(b.capi).toHaveLength(1);
  });

  test("a reload, a new tab or a later visit never resends the same booking", async () => {
    const b = newBrowser(); use(b);
    reportSchedule(booking("visit"), lead);
    await flush();
    b.session = new MemStorage(); // new tab / reload: same localStorage + cookies
    use(b);
    reportSchedule(booking("visit"), lead);
    replayMeta("Schedule");
    await flush();
    expect(schedules(b)).toHaveLength(1);
    expect(b.capi).toHaveLength(1);
  });

  test("the in-site /post-booking replay does not resend a Schedule already sent", async () => {
    const b = newBrowser(); use(b);
    reportSchedule(booking("replay"), lead);
    replayMeta("Schedule");
    replayMeta("Schedule");
    await flush();
    expect(schedules(b)).toHaveLength(1);
    expect(b.capi).toHaveLength(1);
  });

  test("two different bookings by the same person each send once", async () => {
    const b = newBrowser(); use(b);
    const a = reportSchedule(booking("first"), lead);
    const c = reportSchedule(booking("second"), lead);
    await flush();
    expect(a).not.toBe(c);
    expect(schedules(b)).toHaveLength(2);
    expect(b.capi.map((x) => x.event_id).sort()).toEqual([a, c].sort());
  });

  test("100 bookings from 100 visitors at once: 100 events, 100 unique ids, no cross-talk", async () => {
    const browsers = Array.from({ length: 100 }, () => newBrowser());
    const ids: string[] = [];
    for (const [i, b] of browsers.entries()) {
      use(b);
      ids.push(reportSchedule(booking(`bulk-${i}`), { email: `p${i}@x.com`, phone: `555000${String(i).padStart(4, "0")}` })!);
    }
    await flush();
    expect(new Set(ids).size).toBe(100);
    for (const [i, b] of browsers.entries()) {
      expect(schedules(b)).toHaveLength(1);
      expect(b.capi).toHaveLength(1);
      expect(b.capi[0]).toMatchObject({ event_id: `schedule_bulk-${i}`, email: `p${i}@x.com` });
    }
  });

  test("50 bookings in one browser are all kept as sent (registry holds them)", async () => {
    const b = newBrowser(); use(b);
    for (let i = 0; i < 50; i++) reportSchedule(booking(`many-${i}`), lead);
    for (let i = 0; i < 50; i++) reportSchedule(booking(`many-${i}`), lead);
    await flush();
    expect(schedules(b)).toHaveLength(50);
    expect(b.capi).toHaveLength(50);
  });

  test("the server copy is resent with the same event id until our server confirms", async () => {
    const b = newBrowser(); use(b);
    b.capiStatus = [502, 503];
    const id = reportSchedule(booking("retry"), lead);
    await new Promise((r) => setTimeout(r, 150));
    expect(b.capi.length).toBe(3);
    expect(new Set(b.capi.map((x) => x.event_id))).toEqual(new Set([id]));
    expect(delivered(b)).toHaveLength(1);
    expect(schedules(b)).toHaveLength(1); // the pixel fires once, retries are server-only
    expect(b.local.getItem("lead_outbox")).toBe("[]");
  });

  test("a server copy still pending when the tab leaves is sent on the next visit, same id", async () => {
    const b = newBrowser(); use(b);
    b.capiStatus = [500, 500, 500, 500, 500];
    const id = reportSchedule(booking("later"), lead);
    await new Promise((r) => setTimeout(r, 150));
    expect(delivered(b)).toHaveLength(0);
    expect(JSON.parse(b.local.getItem("lead_outbox")!)).toHaveLength(1);
    b.session = new MemStorage(); use(b);
    flushOutbox();
    await flush();
    expect(delivered(b)).toHaveLength(1);
    expect(delivered(b)[0].event_id).toBe(id);
    expect(schedules(b)).toHaveLength(1);
  });

  test("a payload the server rejects (400) is dropped, not retried forever", async () => {
    const b = newBrowser(); use(b);
    b.capiStatus = [400];
    reportSchedule(booking("bad"), lead);
    await new Promise((r) => setTimeout(r, 100));
    expect(b.capi).toHaveLength(1);
    expect(b.local.getItem("lead_outbox")).toBe("[]");
  });

  test("localhost and preview hosts send nothing to Meta", async () => {
    for (const host of ["localhost", "knight-nakanishi-git-x.vercel.app", "knightfit.io.evil.com", "127.0.0.1"]) {
      const b = newBrowser({ host }); use(b);
      expect(reportSchedule(booking("dev"), lead)).toBeUndefined();
      await flush();
      expect(b.fbq).toHaveLength(0);
      expect(b.capi).toHaveLength(0);
    }
  });

  test("bare knightfit.io and www both count as production", async () => {
    for (const host of ["knightfit.io", "www.knightfit.io"]) {
      const b = newBrowser({ host }); use(b);
      expect(reportSchedule(booking(`h-${host}`), lead)).toBeDefined();
      await flush();
      expect(b.capi).toHaveLength(1);
    }
  });

  test("storage fully blocked (private mode): still one send per booking on the page", async () => {
    const b = newBrowser(); use(b);
    b.local.blocked = true; b.session.blocked = true;
    reportSchedule(booking("private"), lead);
    reportSchedule(booking("private"), lead);
    await flush();
    expect(schedules(b)).toHaveLength(1);
    expect(b.capi).toHaveLength(1);
    expect(b.capi[0].email).toBe("ana@example.com");
  });

  test("email and phone come from the quiz's saved details when the booking call has none", async () => {
    const b = newBrowser(); use(b);
    reportLead(4, lead); // quiz submit saves match details
    await flush();
    b.session = new MemStorage(); use(b); // booking on /booking in a new tab
    reportSchedule(booking("from-quiz"), {});
    await flush();
    const sched = b.capi.find((c) => c.event_name === "Schedule");
    expect(sched).toMatchObject({ email: "ana@example.com", phone: "15551234567", first_name: "ana" });
  });

  test("empty strings from the booking do not wipe the saved email and phone", async () => {
    const b = newBrowser(); use(b);
    reportLead(3, lead);
    reportSchedule(booking("blank"), { email: "", phone: "   ", name: undefined });
    await flush();
    const sched = b.capi.find((c) => c.event_name === "Schedule");
    expect(sched).toMatchObject({ email: "ana@example.com", phone: "15551234567" });
  });

  test("a lead with no email or phone still sends Schedule (fbc/fbp/IP/UA match it)", async () => {
    const b = newBrowser({ search: "?fbclid=ONLYCLICK" }); use(b);
    captureClickId();
    reportSchedule(booking("anon"), {});
    await flush();
    expect(b.capi).toHaveLength(1);
    expect(b.capi[0].email).toBeUndefined();
    expect(b.capi[0].phone).toBeUndefined();
    expect(b.capi[0].fbc).toContain("ONLYCLICK");
  });

  test("invalid email and short phone are left out instead of sent malformed", async () => {
    const b = newBrowser(); use(b);
    reportSchedule(booking("junk"), { email: "not-an-email", phone: "12345" });
    await flush();
    expect(b.capi[0].email).toBeUndefined();
    expect(b.capi[0].phone).toBeUndefined();
  });

  test("international numbers keep their country code", async () => {
    const b = newBrowser(); use(b);
    reportSchedule(booking("ph"), { phone: "+63 917 624 1336" });
    await flush();
    expect(b.capi[0].phone).toBe("639176241336");
  });
});

describe("scheduleEventId", () => {
  test("uid is sanitized and capped", () => {
    expect(scheduleEventId({ uid: "a/b?c=d e" })).toBe("schedule_abcde");
    expect(scheduleEventId({ uid: "x".repeat(300) })!.length).toBe("schedule_".length + 80);
  });
  test("no uid: stable id from phone (or email) and call time, with no contact details in it", () => {
    const a = scheduleEventId({ startTime: "2026-12-20T18:00:00Z" }, { phone: "555-123-4567" });
    const b = scheduleEventId({ startTime: "2026-12-20T18:00:00Z" }, { phone: "+1 (555) 123 4567" });
    const c = scheduleEventId({ startTime: "2026-12-21T18:00:00Z" }, { phone: "555-123-4567" });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).not.toContain("555");
    expect(scheduleEventId({ startTime: "2026-12-20T18:00:00Z" }, { email: "A@B.com" })).toBe(
      scheduleEventId({ startTime: "2026-12-20T18:00:00Z" }, { email: "a@b.com" })
    );
  });
  test("nothing stable: undefined (caller uses a random id once)", () => {
    expect(scheduleEventId({})).toBeUndefined();
    expect(scheduleEventId({ uid: "   " })).toBeUndefined();
    expect(scheduleEventId({ uid: 42 as unknown, startTime: null as unknown })).toBeUndefined();
  });
  test("no uid and no details: a random id, still sent once", async () => {
    const b = newBrowser(); use(b);
    const id = reportSchedule({}, {});
    await flush();
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(b.capi).toHaveLength(1);
  });
});

describe("click id (fbclid) capture", () => {
  test("landing with fbclid sets _fbc and a stored copy; later pages without it keep it", async () => {
    const b = newBrowser({ search: "?fbclid=AD1&utm_source=fb" }); use(b);
    captureClickId();
    expect(b.cookies.get("_fbc")).toBeDefined();
    b.search = ""; use(b);
    expect(currentClickId()).toBe("AD1");
    reportSchedule(booking("fbc-later"), lead);
    await flush();
    expect(b.capi[0].fbc).toMatch(/\.AD1$/);
  });

  test("cookie cleared or blocked: the stored copy still carries the click", async () => {
    const b = newBrowser({ search: "?fbclid=AD2" }); use(b);
    captureClickId();
    b.search = ""; b.cookies.delete("_fbc"); use(b);
    expect(currentClickId()).toBe("AD2");
    expect(b.cookies.get("_fbc")).toContain("AD2"); // cookie restored
    b.cookiesBlocked = true; use(b);
    reportSchedule(booking("blocked-cookie"), lead);
    await flush();
    expect(b.capi[0].fbc).toMatch(/\.AD2$/);
  });

  test("a new ad click replaces an older one; the same click keeps its first timestamp", () => {
    const b = newBrowser({ search: "?fbclid=OLD" }); use(b);
    const first = captureClickId()!;
    b.search = "?fbclid=OLD"; use(b);
    expect(captureClickId()).toBe(first);
    b.search = "?fbclid=NEW"; use(b);
    expect(captureClickId()).toMatch(/\.NEW$/);
  });

  test("a click id with dots survives intact", () => {
    const b = newBrowser({ search: "?fbclid=Iw.AR3.x_y" }); use(b);
    captureClickId();
    b.search = ""; use(b);
    expect(currentClickId()).toBe("Iw.AR3.x_y");
  });

  test("an expired stored copy (over 90 days) is not used", () => {
    const b = newBrowser(); use(b);
    b.local.setItem("meta_fbc", JSON.stringify({ value: "fb.1.1.STALE", savedAt: Date.now() - 91 * 86400000 }));
    expect(currentClickId()).toBeUndefined();
  });

  test("no ad click: no fbc invented", async () => {
    const b = newBrowser(); use(b);
    reportSchedule(booking("organic"), lead);
    await flush();
    expect(b.capi[0].fbc).toBeUndefined();
  });
});

describe("external confirmation page URL", () => {
  const base = "https://confirmation.example.com/knight?x=1";
  test("carries fbclid, UTMs and the booking's Schedule event id", () => {
    const b = newBrowser({ search: "?fbclid=AD9&utm_source=fb&utm_campaign=c1" }); use(b);
    captureClickId();
    const url = new URL(externalPostBookingUrl("schedule_abc", base));
    expect(url.searchParams.get("fbclid")).toBe("AD9");
    expect(url.searchParams.get("event_id")).toBe("schedule_abc");
    expect(url.searchParams.get("utm_source")).toBe("fb");
    expect(url.searchParams.get("utm_campaign")).toBe("c1");
    expect(url.searchParams.get("x")).toBe("1");
  });
  test("fbclid from the stored click when the booking page URL has none", () => {
    const b = newBrowser({ search: "?fbclid=AD10" }); use(b);
    captureClickId();
    b.search = ""; b.cookies.delete("_fbc"); use(b);
    expect(new URL(externalPostBookingUrl(undefined, base)).searchParams.get("fbclid")).toBe("AD10");
  });
  test("no event id and no click: nothing extra added", () => {
    const b = newBrowser(); use(b);
    const url = new URL(externalPostBookingUrl(undefined, base));
    expect(url.searchParams.has("event_id")).toBe(false);
    expect(url.searchParams.has("fbclid")).toBe(false);
  });
});

describe("odd cookies", () => {
  test("a malformed _fbc cookie does not break the send", async () => {
    const b = newBrowser(); b.cookies.set("_fbc", "fb.1.1.%E0%A4%A"); use(b);
    reportSchedule(booking("odd-cookie"), lead);
    await flush();
    expect(b.capi).toHaveLength(1);
  });
});
