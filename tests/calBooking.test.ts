import { describe, expect, test } from "bun:test";
import {
  BOOKING_WAIT_MS, cleanUid, createBookingCollector, isComplete, isoTime, mergeBooking, readCalBooking, type CalBooking,
} from "../src/lib/calBooking";

const V2 = { uid: "abc123XYZ", title: "Gameplan", startTime: "2026-12-18T17:00:00.000Z", endTime: "2026-12-18T18:00:00.000Z", status: "ACCEPTED", paymentRequired: false };
// Cal's deprecated message: no uid or startTime at the top level.
const LEGACY = { confirmed: true, eventType: { id: 1 }, date: "2026-12-18T17:00:00.000Z", duration: 60, organizer: { name: "Knight" } };

/** Fake clock so timing is exact and the test never sleeps. */
function fakeTimers() {
  let now = 0;
  const pending: { at: number; fn: () => void; id: number }[] = [];
  let next = 1;
  return {
    setTimer: (fn: () => void, ms: number) => { const id = next++; pending.push({ at: now + ms, fn, id }); return id; },
    clearTimer: (id: unknown) => { const i = pending.findIndex((p) => p.id === id); if (i >= 0) pending.splice(i, 1); },
    advance(ms: number) { now += ms; for (const p of pending.filter((p) => p.at <= now)) { pending.splice(pending.indexOf(p), 1); p.fn(); } },
    get pending() { return pending.length; },
  };
}

describe("readCalBooking", () => {
  test("V2 message gives uid, start and end", () => {
    expect(readCalBooking(V2)).toEqual({ uid: "abc123XYZ", startTime: "2026-12-18T17:00:00.000Z", endTime: "2026-12-18T18:00:00.000Z" });
  });
  test("old message gives start from date and end from duration, no uid", () => {
    expect(readCalBooking(LEGACY)).toEqual({ startTime: "2026-12-18T17:00:00.000Z", endTime: "2026-12-18T18:00:00.000Z" });
  });
  test("nested booking object is read too", () => {
    expect(readCalBooking({ booking: { uid: "u1", startTime: "2026-12-18T17:00:00Z", endTime: "2026-12-18T17:30:00Z" } }))
      .toEqual({ uid: "u1", startTime: "2026-12-18T17:00:00.000Z", endTime: "2026-12-18T17:30:00.000Z" });
  });
  test("offsets are normalized to UTC", () => {
    expect(readCalBooking({ startTime: "2026-12-18T11:00:00-06:00" }).startTime).toBe("2026-12-18T17:00:00.000Z");
  });
  test.each([undefined, null, "x", 5, {}, { startTime: "" }, { startTime: "tomorrow" }, { startTime: "2026-13-45T99:99" }, { uid: "../etc/passwd" }, { uid: "a b" }, { date: "Dec 18" }, { startTime: 1797600000 }])(
    "junk %p gives nothing usable", (data) => {
      const b = readCalBooking(data);
      expect(b.startTime).toBeUndefined();
      expect(b.uid).toBeUndefined();
    });
  test("bad duration never invents an end", () => {
    for (const duration of [0, -5, "x", 100000, undefined]) expect(readCalBooking({ ...LEGACY, duration }).endTime).toBeUndefined();
  });
  test("helpers", () => {
    expect(isoTime(" 2026-12-18T17:00:00Z ")).toBe("2026-12-18T17:00:00.000Z");
    expect(cleanUid("x".repeat(101))).toBeUndefined();
    expect(mergeBooking({ startTime: "a" }, { uid: "u", startTime: "b" })).toEqual({ uid: "u", startTime: "a", endTime: undefined });
    expect(isComplete({ uid: "u" })).toBe(false);
    expect(isComplete({ uid: "u", startTime: "s" })).toBe(true);
  });
});

describe("booking collector (the bug: old message first used to win with a blank time)", () => {
  const run = (msgs: unknown[], gapMs = 10) => {
    const t = fakeTimers();
    const calls: CalBooking[] = [];
    const c = createBookingCollector((b) => calls.push(b), t);
    for (const m of msgs) { c.receive(m); t.advance(gapMs); }
    t.advance(BOOKING_WAIT_MS + 1);
    return { calls, t };
  };

  test("old message then V2: acts once, with uid and call time", () => {
    const { calls } = run([LEGACY, V2]);
    expect(calls).toEqual([{ uid: "abc123XYZ", startTime: "2026-12-18T17:00:00.000Z", endTime: "2026-12-18T18:00:00.000Z" }]);
  });
  test("V2 then old message: acts at once on V2, once only", () => {
    const t = fakeTimers();
    const calls: CalBooking[] = [];
    const c = createBookingCollector((b) => calls.push(b), t);
    c.receive(V2);
    expect(calls).toHaveLength(1);
    c.receive(LEGACY);
    t.advance(5000);
    expect(calls).toHaveLength(1);
    expect(t.pending).toBe(0);
  });
  test("only the old message: acts after the wait, still with the call time from date", () => {
    const { calls } = run([LEGACY]);
    expect(calls).toEqual([{ startTime: "2026-12-18T17:00:00.000Z", endTime: "2026-12-18T18:00:00.000Z" }]);
  });
  test("an empty message still routes the visitor after the wait (never hangs)", () => {
    const { calls } = run([undefined]);
    expect(calls).toEqual([{}]);
  });
  test("V2 duplicated: one action", () => {
    expect(run([V2, V2, V2]).calls).toHaveLength(1);
  });
  test("V2 arriving after the wait is ignored (visitor already moved on)", () => {
    const t = fakeTimers();
    const calls: CalBooking[] = [];
    const c = createBookingCollector((b) => calls.push(b), t);
    c.receive(LEGACY); t.advance(BOOKING_WAIT_MS + 1); c.receive(V2);
    expect(calls).toHaveLength(1);
  });
  test("cancel on unmount stops a pending action", () => {
    const t = fakeTimers();
    const calls: CalBooking[] = [];
    const c = createBookingCollector((b) => calls.push(b), t);
    c.receive(LEGACY); c.cancel(); t.advance(10_000); c.receive(V2);
    expect(calls).toHaveLength(0);
    expect(c.done).toBe(true);
  });
  test("separate visitors never share a booking", () => {
    const t = fakeTimers();
    const got: CalBooking[][] = [[], []];
    const a = createBookingCollector((b) => got[0].push(b), t);
    const b = createBookingCollector((x) => got[1].push(x), t);
    a.receive(LEGACY); b.receive({ ...V2, uid: "other", startTime: "2026-12-20T15:00:00Z" }); a.receive(V2);
    expect(got[0][0].uid).toBe("abc123XYZ");
    expect(got[1][0]).toEqual({ uid: "other", startTime: "2026-12-20T15:00:00.000Z", endTime: "2026-12-18T18:00:00.000Z" });
  });
});
