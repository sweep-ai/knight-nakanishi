import { isGrade, PIXEL_MIN_GRADE } from "./leadGrade";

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
const FBP_WAIT_MS = 800;
const PROD_HOST = /(^|\.)knightfit\.io$/;

/** Only the production domain reports to Meta, so local and preview traffic stays out of the pixel. */
function isProdHost(): boolean {
  return typeof window !== "undefined" && PROD_HOST.test(window.location.hostname);
}

function visitorId(): string {
  let id = localStorage.getItem("sweep_visitor_id");
  if (!id) {
    id = `visitor_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
    localStorage.setItem("sweep_visitor_id", id);
  }
  return id;
}

declare global {
  interface Window {
    fbq?: (...args: unknown[]) => void;
  }
}

function cookie(name: string): string | undefined {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = document.cookie.match(new RegExp(`(?:^|; )${escaped}=([^;]*)`));
  return match ? decodeURIComponent(match[1]) : undefined;
}

function ensureFbc(): string | undefined {
  const existing = cookie("_fbc");
  if (existing) return existing;
  const fbclid = new URLSearchParams(window.location.search).get("fbclid");
  if (!fbclid) return undefined;
  const value = `fb.1.${Date.now()}.${fbclid}`;
  document.cookie = `_fbc=${encodeURIComponent(value)}; path=/; max-age=7776000; samesite=lax`;
  return value;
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
