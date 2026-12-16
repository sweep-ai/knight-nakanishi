import type { VercelRequest, VercelResponse } from "@vercel/node";
import { enqueueCloseLoop, flatFields, needsClientRetry, toE164 } from "./_closeloop.js";
import { cleanUid, isoTime } from "../src/lib/calBooking.js";

// Called by the in-quiz Cal embed after a successful booking. Moves the lead into the
// CloseLoop "booked" scenario with the call time, so the AI confirms instead of trying to book.
// Order with /api/quiz-submit does not matter: if the lead is unknown here it is created as booked,
// and the later inbound call returns "exists" without changing the scenario.

type BookedBody = {
  name?: string;
  email?: string;
  phone?: string;
  callStart?: string;
  callEnd?: string;
  /** Cal.com booking uid, used to look the call time up when the browser didn't have it. */
  bookingUid?: string;
  timezone?: string;
};

const CAL_API = "https://api.cal.com/v2/bookings/";
const CAL_API_VERSION = "2026-02-25";
const CAL_TIMEOUT_MS = 5_000;

export type CalLookup =
  | { ok: true; start: string; end?: string }
  | { ok: false; reason: string };

/**
 * Looks a booking's call time up from Cal.com by its uid. Uses CAL_API_KEY when it is set.
 * Never throws: any failure comes back as { ok: false, reason }.
 */
export async function lookupCalBooking(uid: string): Promise<CalLookup> {
  const clean = cleanUid(uid);
  if (!clean) return { ok: false, reason: "invalid booking uid" };
  const headers: Record<string, string> = { "cal-api-version": CAL_API_VERSION };
  const key = (process.env.CAL_API_KEY || "").trim();
  if (key) headers.Authorization = `Bearer ${key}`;
  try {
    const res = await fetch(`${CAL_API}${encodeURIComponent(clean)}`, {
      headers,
      signal: AbortSignal.timeout(CAL_TIMEOUT_MS),
    });
    if (!res.ok) return { ok: false, reason: `cal ${res.status}${key ? "" : " (no CAL_API_KEY)"}` };
    const json = (await res.json().catch(() => null)) as { data?: unknown } | null;
    const data = json?.data;
    // A recurring booking comes back as a list; use the earliest upcoming item.
    const items = (Array.isArray(data) ? data : [data]).filter((x): x is Record<string, unknown> => !!x && typeof x === "object");
    const times = items
      .map((x) => ({ start: isoTime(x.start), end: isoTime(x.end), status: x.status }))
      .filter((x): x is { start: string; end: string | undefined; status: unknown } => !!x.start && x.status !== "cancelled")
      .sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
    if (!times.length) return { ok: false, reason: "cal booking has no start time" };
    return { ok: true, start: times[0].start, end: times[0].end };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : "cal lookup failed" };
  }
}

function splitName(fullName: string): {
  first_name?: string;
  last_name?: string;
} {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return {};
  if (parts.length === 1) return { first_name: parts[0] };
  return { first_name: parts[0], last_name: parts.slice(1).join(" ") };
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

  let body: BookedBody;
  try {
    body = (typeof req.body === "string" ? JSON.parse(req.body) : req.body) || {};
  } catch {
    return res.status(400).json({ error: "Invalid JSON body" });
  }

  const rawPhone = body.phone?.trim();
  if (!rawPhone || rawPhone.replace(/\D/g, "").length < 10) {
    return res.status(400).json({ error: "valid phone required" });
  }
  const phone = toE164(rawPhone, body.timezone) || rawPhone;

  let callStart = isoTime(body.callStart);
  let callEnd = isoTime(body.callEnd);
  const bookingUid = cleanUid(body.bookingUid);
  if (!callStart && bookingUid) {
    const lookup = await lookupCalBooking(bookingUid);
    if (lookup.ok) {
      callStart = lookup.start;
      callEnd = callEnd ?? lookup.end;
      console.log("CALL_TIME_RECOVERED_FROM_CAL", JSON.stringify({ phone_last4: phone.slice(-4) }));
    } else {
      console.error("CALL_TIME_LOOKUP_FAILED", JSON.stringify({ phone_last4: phone.slice(-4), reason: lookup.reason }));
    }
  }
  if (!callStart) {
    // Still tell CloseLoop the lead booked, so the AI stops trying to book them, but flag it loudly.
    console.error(
      "CLOSELOOP_BOOKED_NO_CALL_TIME",
      JSON.stringify({ phone_last4: phone.slice(-4), has_booking_uid: Boolean(bookingUid) })
    );
  }

  const context = flatFields(
    {
      call_start: callStart,
      call_end: callEnd,
      timezone: body.timezone,
      call_type: "Gameplan call",
    },
    500
  );

  const result = await enqueueCloseLoop({
    path: "/leads/event",
    key: `booked_${phone}_${context.call_start || bookingUid || ""}`,
    body: {
      phone,
      event: "set_scenario",
      scenario: "booked",
      context,
      ...splitName(body.name || ""),
      email: body.email?.trim() || undefined,
      source: "Funnel quiz – booked in quiz",
    },
  });

  console.log("closeloop-booked result", JSON.stringify(result));
  if (needsClientRetry(result)) {
    // Neither the queue nor CloseLoop took it: the browser outbox resends. The visitor never sees this.
    console.error("CLOSELOOP_NOT_DELIVERED asking browser to retry", JSON.stringify(result));
    return res.status(503).json({ ok: false, retry: true });
  }
  return res.status(200).json({ ok: true });
}
