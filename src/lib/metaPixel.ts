import { isGrade, PIXEL_MIN_GRADE } from "./leadGrade";
import { sendReliably } from "./outbox";

type MetaEvent = "PageView" | "Lead" | "Schedule";

type MetaMatch = {
  eventId?: string;
  eventTime?: number;
  email?: string;
  phone?: string;
  name?: string;
};

const PIXEL_ID = "2443434819397044";
const LEAD_EVENT_KEY = "meta_lead_event_id";
const LEAD_TIME_KEY = "meta_lead_event_time";
const SCHEDULE_EVENT_KEY = "meta_schedule_event_id";
const SCHEDULE_TIME_KEY = "meta_schedule_event_time";
const MATCH_KEY = "meta_match";
const SENT_KEY = "meta_sent_event_ids";
/** Schedule ids already sent, kept across tabs and visits so one booking never reaches Meta twice. */
const SCHEDULE_SENT_KEY = "meta_schedule_sent_ids";
const SCHEDULE_SENT_MAX = 50;
/** First-party copy of the click id, in case the _fbc cookie is blocked or cleared before booking. */
const FBC_STORAGE_KEY = "meta_fbc";
const FBC_MAX_AGE_S = 7776000; // 90 days, same as Meta's own _fbc cookie
const FBP_WAIT_MS = 800;
const PROD_HOST = /(^|\.)(knightfit\.io|vercel\.app)$/; // PREVIEW ONLY: fbq and fetch are stubbed in index.html

/** Only the production domain reports to Meta, so local and preview traffic stays out of the pixel. */
function isProdHost(): boolean {
  return typeof window !== "undefined" && PROD_HOST.test(window.location.hostname);
}

let pageVisitorId: string | undefined;

function visitorId(): string {
  try {
    let id = localStorage.getItem("sweep_visitor_id");
    if (!id) {
      id = `visitor_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
      localStorage.setItem("sweep_visitor_id", id);
    }
    return id;
  } catch {
    // storage blocked (private mode): keep one id for this page
    pageVisitorId ||= `visitor_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
    return pageVisitorId;
  }
}

declare global {
  interface Window {
    fbq?: (...args: unknown[]) => void;
  }
}

function cookie(name: string): string | undefined {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = document.cookie.match(new RegExp(`(?:^|; )${escaped}=([^;]*)`));
  if (!match) return undefined;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

function storedFbc(): string | undefined {
  try {
    const raw = localStorage.getItem(FBC_STORAGE_KEY);
    if (!raw) return undefined;
    const { value, savedAt } = JSON.parse(raw) as { value?: string; savedAt?: number };
    if (!value || !savedAt || Date.now() - savedAt > FBC_MAX_AGE_S * 1000) return undefined;
    return value;
  } catch {
    return undefined;
  }
}

function clickIdOf(fbc: string | undefined): string | undefined {
  if (!fbc) return undefined;
  const parts = fbc.split(".");
  return parts.length >= 4 ? parts.slice(3).join(".") : undefined;
}

/**
 * Save the ad click id (fbclid) the moment a visitor lands, as the _fbc cookie and a localStorage copy,
 * so the Lead and Schedule sent later (even from another page of the site) carry it. A new ad click
 * replaces an older one; the same click keeps its original timestamp. Safe to call on every page load.
 */
export function captureClickId(): string | undefined {
  if (typeof window === "undefined") return undefined;
  const fbclid = new URLSearchParams(window.location.search).get("fbclid")?.trim();
  const fromCookie = cookie("_fbc");
  const existing = fromCookie || storedFbc();
  if (!fbclid) {
    if (existing && !fromCookie) writeFbcCookie(existing);
    return existing;
  }
  if (existing && clickIdOf(existing) === fbclid) {
    if (!cookie("_fbc")) writeFbc(existing);
    return existing;
  }
  const value = `fb.1.${Date.now()}.${fbclid}`;
  writeFbc(value);
  return value;
}

function writeFbcCookie(value: string) {
  try {
    document.cookie = `_fbc=${encodeURIComponent(value)}; path=/; max-age=${FBC_MAX_AGE_S}; samesite=lax`;
  } catch {
    // cookies blocked: the localStorage copy still carries it
  }
}

function writeFbc(value: string) {
  writeFbcCookie(value);
  try {
    localStorage.setItem(FBC_STORAGE_KEY, JSON.stringify({ value, savedAt: Date.now() }));
  } catch {
    // storage blocked
  }
}

function ensureFbc(): string | undefined {
  return captureClickId();
}

/** The ad click id (fbclid) this visitor arrived with: from the URL, the _fbc cookie or the saved copy. */
export function currentClickId(): string | undefined {
  if (typeof window === "undefined") return undefined;
  return clickIdOf(captureClickId());
}

async function waitForFbp(): Promise<string | undefined> {
  const started = Date.now();
  let fbp = cookie("_fbp");
  while (!fbp && Date.now() - started < FBP_WAIT_MS) {
    await new Promise((resolve) => window.setTimeout(resolve, 100));
    fbp = cookie("_fbp");
  }
  return fbp;
}

export function normalizeEmail(email: string | undefined): string | undefined {
  const value = email?.trim().toLowerCase();
  if (!value || !value.includes("@")) return undefined;
  return value;
}

export function normalizePhone(phone: string | undefined): string | undefined {
  if (!phone) return undefined;
  let digits = phone.replace(/\D/g, "").replace(/^0+/, "");
  if (digits.length === 10) digits = `1${digits}`;
  if (digits.length < 11) return undefined;
  return digits;
}

export function splitName(name: string | undefined): { first?: string; last?: string } {
  if (!name) return {};
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const clean = (part: string) => part.toLowerCase().replace(/[^\p{L}]/gu, "");
  const first = parts[0] ? clean(parts[0]) : "";
  const last = parts.length > 1 ? clean(parts.slice(1).join("")) : "";
  return { first: first || undefined, last: last || undefined };
}

function readMatch(): MetaMatch {
  // sessionStorage first, localStorage fallback so a new tab / reset session keeps match data.
  for (const store of [sessionStorage, localStorage]) {
    try {
      const raw = store.getItem(MATCH_KEY);
      if (raw) return JSON.parse(raw) as MetaMatch;
    } catch {
      // try next store
    }
  }
  return {};
}

function saveMatch(details: MetaMatch) {
  if (!details.email && !details.phone && !details.name) return;
  const prev = readMatch();
  const value = JSON.stringify({
    email: details.email || prev.email,
    phone: details.phone || prev.phone,
    name: details.name || prev.name,
  });
  for (const store of [sessionStorage, localStorage]) {
    try {
      store.setItem(MATCH_KEY, value);
    } catch {
      // storage blocked or full
    }
  }
}

function attachAdvancedMatch(match: MetaMatch) {
  if (typeof window.fbq !== "function") return;
  const userData: Record<string, string> = {};
  const email = normalizeEmail(match.email);
  const phone = normalizePhone(match.phone);
  const { first, last } = splitName(match.name);
  const externalId = visitorId();
  if (email) userData.em = email;
  if (phone) userData.ph = phone;
  if (first) userData.fn = first;
  if (last) userData.ln = last;
  if (externalId) userData.external_id = externalId;
  if (Object.keys(userData).length) window.fbq("init", PIXEL_ID, userData);
}

function sendCapi(body: Record<string, unknown>) {
  void waitForFbp().then((fbp) => {
    void fetch("/api/meta-capi", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, fbp: fbp || body.fbp }),
      keepalive: true,
    }).catch(() => {});
  });
}

function sentIds(): string[] {
  try {
    const raw = sessionStorage.getItem(SENT_KEY);
    return raw ? (JSON.parse(raw) as string[]) : [];
  } catch {
    return [];
  }
}

function markSent(eventId: string) {
  try {
    const ids = sentIds();
    if (!ids.includes(eventId)) sessionStorage.setItem(SENT_KEY, JSON.stringify([...ids, eventId].slice(-20)));
  } catch {
    // storage blocked or full
  }
}

export function trackMeta(event: MetaEvent, details: MetaMatch = {}) {
  if (!isProdHost()) return undefined;
  const eventId = details.eventId || crypto.randomUUID();
  const eventTime = details.eventTime || Math.floor(Date.now() / 1000);
  saveMatch(details);
  if (!details.eventId && event === "Lead") {
    sessionStorage.setItem(LEAD_EVENT_KEY, eventId);
    sessionStorage.setItem(LEAD_TIME_KEY, String(eventTime));
  }
  if (!details.eventId && event === "Schedule") {
    sessionStorage.setItem(SCHEDULE_EVENT_KEY, eventId);
    sessionStorage.setItem(SCHEDULE_TIME_KEY, String(eventTime));
  }

  const match = { ...readMatch(), ...details };
  attachAdvancedMatch(match);
  if (typeof window.fbq === "function") {
    window.fbq("track", event, {}, { eventID: eventId });
  }

  const { first, last } = splitName(match.name);
  sendCapi({
    event_name: event,
    event_id: eventId,
    event_time: eventTime,
    event_source_url: window.location.href,
    fbp: cookie("_fbp"),
    fbc: ensureFbc(),
    email: normalizeEmail(match.email),
    phone: normalizePhone(match.phone),
    first_name: first,
    last_name: last,
    external_id: visitorId(),
  });
  markSent(eventId);

  return eventId;
}

/**
 * Send the quiz Lead to Meta (pixel + CAPI, one shared event id for dedup) only for a grade
 * of PIXEL_MIN_GRADE or higher. Lower grades clear any stored Lead id so /booking can't replay it.
 * Returns the event id when a Lead was sent.
 */
export function reportLead(grade: unknown, details: MetaMatch = {}): string | undefined {
  if (!isGrade(grade) || grade < PIXEL_MIN_GRADE) {
    forgetMeta("Lead");
    return undefined;
  }
  return trackMeta("Lead", details);
}

/** Drop a stored event id so a later page (e.g. /booking) does not replay an event that was never sent. */
export function forgetMeta(event: "Lead" | "Schedule") {
  try {
    sessionStorage.removeItem(event === "Lead" ? LEAD_EVENT_KEY : SCHEDULE_EVENT_KEY);
    sessionStorage.removeItem(event === "Lead" ? LEAD_TIME_KEY : SCHEDULE_TIME_KEY);
  } catch {
    // storage blocked: nothing stored to replay
  }
}

export function replayMeta(event: "Lead" | "Schedule") {
  const eventId = sessionStorage.getItem(event === "Lead" ? LEAD_EVENT_KEY : SCHEDULE_EVENT_KEY);
  // Only a safety net: skip if this event already went out, or Meta receives it twice.
  if (!eventId || sentIds().includes(eventId)) return;
  const timeKey = event === "Lead" ? LEAD_TIME_KEY : SCHEDULE_TIME_KEY;
  const storedTime = Number(sessionStorage.getItem(timeKey));
  trackMeta(event, {
    ...readMatch(),
    eventId,
    eventTime: Number.isFinite(storedTime) && storedTime > 0 ? storedTime : undefined,
  });
}

function scheduleSentIds(): string[] {
  try {
    const raw = localStorage.getItem(SCHEDULE_SENT_KEY);
    const ids = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

function markScheduleSent(eventId: string) {
  try {
    const ids = scheduleSentIds().filter((id) => id !== eventId);
    localStorage.setItem(SCHEDULE_SENT_KEY, JSON.stringify([...ids, eventId].slice(-SCHEDULE_SENT_MAX)));
  } catch {
    // storage blocked: the in-memory set still stops repeats on this page
  }
}

/** Ids sent in this page's lifetime, for when storage is blocked (private mode). */
const scheduleSentInPage = new Set<string>();

/** Short stable hash (FNV-1a, 2 rounds) so an id can be derived without putting contact details in it. */
function stableHash(value: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ value.length;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ c, 0x5bd1e995) >>> 0;
  }
  return `${a.toString(36)}${b.toString(36)}`;
}

export type BookingRef = { uid?: unknown; startTime?: unknown };

/**
 * One event id per booking, the same every time it is computed for that booking: Cal.com's booking
 * uid when the embed gives one, otherwise a hash of the lead's phone/email and the call time.
 * Returns undefined when there is nothing stable to build it from.
 */
export function scheduleEventId(booking: BookingRef, details: MetaMatch = {}): string | undefined {
  const uid = typeof booking.uid === "string" ? booking.uid.trim() : "";
  if (uid) return `schedule_${uid.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 80)}`;
  const start = typeof booking.startTime === "string" ? booking.startTime.trim() : "";
  const who = normalizePhone(details.phone) || normalizeEmail(details.email);
  if (start && who) return `schedule_${stableHash(`${who}|${start}`)}`;
  return undefined;
}

/**
 * Send one Schedule per booking: the pixel in the browser plus the server event (hashed email and
 * phone, name, fbc, fbp, external_id; the server adds IP and user agent), both with the same event id
 * so Meta keeps one. The server event goes through the outbox, which keeps it on the device and resends
 * until our server confirms, so a redirect, a closed tab or a dropped connection does not lose it.
 * A booking already sent (same event id) is not sent again, from any tab or later visit.
 * Returns the event id, or undefined when nothing was sent (non-production host).
 */
export function reportSchedule(booking: BookingRef, details: MetaMatch = {}): string | undefined {
  if (!isProdHost()) return undefined;
  const match = { ...readMatch(), ...stripEmpty(details) };
  const eventId = scheduleEventId(booking, match) || crypto.randomUUID();
  if (scheduleSentInPage.has(eventId) || scheduleSentIds().includes(eventId)) return eventId;
  scheduleSentInPage.add(eventId);
  markScheduleSent(eventId);
  markSent(eventId);
  const eventTime = Math.floor(Date.now() / 1000);
  try {
    sessionStorage.setItem(SCHEDULE_EVENT_KEY, eventId);
    sessionStorage.setItem(SCHEDULE_TIME_KEY, String(eventTime));
  } catch {
    // storage blocked
  }
  saveMatch(match);

  attachAdvancedMatch(match);
  if (typeof window.fbq === "function") {
    window.fbq("track", "Schedule", {}, { eventID: eventId });
  }

  const { first, last } = splitName(match.name);
  sendReliably(
    "/api/meta-capi",
    {
      event_name: "Schedule",
      event_id: eventId,
      event_time: eventTime,
      event_source_url: window.location.href,
      fbp: cookie("_fbp"),
      fbc: ensureFbc(),
      email: normalizeEmail(match.email),
      phone: normalizePhone(match.phone),
      first_name: first,
      last_name: last,
      external_id: visitorId(),
    },
    `meta_capi_${eventId}`
  );
  return eventId;
}

function stripEmpty(details: MetaMatch): MetaMatch {
  const out: MetaMatch = {};
  for (const [key, value] of Object.entries(details) as [keyof MetaMatch, unknown][]) {
    if (typeof value === "string" ? value.trim() : value !== undefined && value !== null) {
      (out as Record<string, unknown>)[key] = value;
    }
  }
  return out;
}
