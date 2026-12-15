import { beforeEach, describe, expect, test } from "bun:test";
import { replayMeta, reportLead, trackMeta, forgetMeta } from "../src/lib/metaPixel";

class MemStorage {
  map = new Map<string, string>();
  getItem(k: string) { return this.map.has(k) ? this.map.get(k)! : null; }
  setItem(k: string, v: string) { this.map.set(k, String(v)); }
  removeItem(k: string) { this.map.delete(k); }
  clear() { this.map.clear(); }
}

type Browser = {
  session: MemStorage; local: MemStorage; cookie: string;
  fbq: unknown[][]; capi: Record<string, unknown>[]; host: string;
};

function newBrowser(host = "knightfit.io"): Browser {
  return { session: new MemStorage(), local: new MemStorage(), cookie: "_fbp=fb.1.1.123", fbq: [], capi: [], host };
}

/** Point the module's browser globals at one simulated visitor. */
function use(b: Browser) {
  const g = globalThis as Record<string, unknown>;
  g.sessionStorage = b.session;
  g.localStorage = b.local;
  g.document = { get cookie() { return b.cookie; }, set cookie(v: string) { b.cookie += `; ${v.split(";")[0]}`; } };
  g.window = {
    location: { hostname: b.host, search: "?fbclid=abc", href: `https://${b.host}/` },
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    fbq: (...args: unknown[]) => b.fbq.push(args),
  };
  g.fetch = async (url: string, init: { body: string }) => {
    if (url === "/api/meta-capi") b.capi.push(JSON.parse(init.body));
    return new Response("{}");
  };
}

const flush = () => new Promise((r) => setTimeout(r, 20));
const leads = (b: Browser) => b.fbq.filter((a) => a[0] === "track" && a[1] === "Lead");
const details = { email: "A@B.com", phone: "+15551234567", name: "Ana Cruz" };

describe("reportLead: only grades 3 and 4 reach Meta", () => {
  test.each([1, 2])("grade %d sends no pixel Lead and no CAPI Lead", async (grade) => {
    const b = newBrowser(); use(b);
    expect(reportLead(grade, details)).toBeUndefined();
    await flush();
    expect(leads(b)).toHaveLength(0);
    expect(b.capi).toHaveLength(0);
  });

  test.each([3, 4])("grade %d sends one pixel Lead and one CAPI Lead with the same event id", async (grade) => {
    const b = newBrowser(); use(b);
    const id = reportLead(grade, details);
    await flush();
    expect(typeof id).toBe("string");
    expect(leads(b)).toHaveLength(1);
    expect((leads(b)[0][3] as { eventID: string }).eventID).toBe(id);
    expect(b.capi).toHaveLength(1);
    expect(b.capi[0]).toMatchObject({ event_name: "Lead", event_id: id, email: "a@b.com", phone: "15551234567", first_name: "ana", last_name: "cruz" });
  });

  test.each([0, 5, "4", null, undefined, NaN, 3.5])("invalid grade %p is treated as low", async (grade) => {
    const b = newBrowser(); use(b);
    expect(reportLead(grade, details)).toBeUndefined();
    await flush();
    expect(b.fbq.length + b.capi.length).toBe(0);
  });

  test("non-production host never reports, whatever the grade", async () => {
    const b = newBrowser("knight-nakanishi-git-x.vercel.app"); use(b);
    expect(reportLead(4, details)).toBeUndefined();
    await flush();
    expect(b.fbq.length + b.capi.length).toBe(0);
  });
});

describe("replay on /booking stays in step with the grade", () => {
  test("a low grade clears a stored Lead id so /booking cannot replay it", async () => {
    const b = newBrowser(); use(b);
    b.session.setItem("meta_lead_event_id", "stale-id");
    b.session.setItem("meta_lead_event_time", "123");
    reportLead(2, details);
    replayMeta("Lead");
    await flush();
    expect(b.session.getItem("meta_lead_event_id")).toBeNull();
    expect(b.fbq.length + b.capi.length).toBe(0);
  });

  test("a sent grade-4 Lead is not sent again by the /booking replay (dedup)", async () => {
    const b = newBrowser(); use(b);
    reportLead(4, details);
    replayMeta("Lead");
    await flush();
    expect(leads(b)).toHaveLength(1);
    expect(b.capi).toHaveLength(1);
  });

  test("replay re-sends with the same event id when the first send was lost", async () => {
    const b = newBrowser(); use(b);
    const id = reportLead(3, details)!;
    await flush();
    b.session.removeItem("meta_sent_event_ids"); // e.g. page unloaded before the send settled
    replayMeta("Lead");
    await flush();
    expect(b.capi.map((e) => e.event_id)).toEqual([id, id]);
  });

  test("forgetMeta survives blocked storage", () => {
    const b = newBrowser(); use(b);
    (globalThis as Record<string, unknown>).sessionStorage = { removeItem() { throw new Error("blocked"); } };
    expect(() => forgetMeta("Lead")).not.toThrow();
  });

  test("Schedule tracking is unchanged by the grade gate", async () => {
    const b = newBrowser(); use(b);
    reportLead(1, details);
    trackMeta("Schedule");
    await flush();
    expect(b.fbq.filter((a) => a[1] === "Schedule")).toHaveLength(1);
    expect(b.capi.map((e) => e.event_name)).toEqual(["Schedule"]);
  });
});

describe("concurrent visitors", () => {
  test("200 visitors submitting at once each get their own Lead decision and event id", async () => {
    const browsers = Array.from({ length: 200 }, () => newBrowser());
    const grades = browsers.map((_, i) => (i % 4) + 1);
    const ids: (string | undefined)[] = [];
    // Interleave: each visitor's call runs with its own storage, like separate tabs/devices.
    await Promise.all(browsers.map(async (b, i) => {
      await new Promise((r) => setTimeout(r, i % 5));
      use(b);
      ids[i] = reportLead(grades[i], { ...details, email: `v${i}@x.com` });
    }));
    await flush();
    browsers.forEach((b, i) => {
      if (grades[i] >= 3) {
        expect(leads(b)).toHaveLength(1);
        expect(b.session.getItem("meta_lead_event_id")).toBe(ids[i]!);
      } else {
        expect(leads(b)).toHaveLength(0);
        expect(b.session.getItem("meta_lead_event_id")).toBeNull();
      }
    });
    const sent = ids.filter(Boolean);
    expect(new Set(sent).size).toBe(sent.length); // no shared or reused event ids
    expect(sent).toHaveLength(100);
  });
});
