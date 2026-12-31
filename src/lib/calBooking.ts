/**
 * Reads a Cal.com embed "booking succeeded" message into one booking record.
 *
 * Cal fires two messages for one booking: the deprecated `bookingSuccessful` (no uid or start
 * time at the top level; it has `date` and `duration`) and `bookingSuccessfulV2` (flat `uid`,
 * `startTime`, `endTime`). The site used to act on whichever came first, which was the old one,
 * so CloseLoop got "booked" with a blank call time. The collector below merges both and waits a
 * moment for the full record before acting.
 */
export type CalBooking = { uid?: string; startTime?: string; endTime?: string };

const UID_RE = /^[A-Za-z0-9_-]{1,100}$/;

/** A real date-time as an ISO string, or undefined. */
export function isoTime(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value.trim())) return undefined;
  const ms = Date.parse(value.trim());
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

export function cleanUid(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const uid = value.trim();
  return UID_RE.test(uid) ? uid : undefined;
}

/** Reads either Cal message shape (V2 flat fields, or the old one with `date`/`duration`/`booking`). */
export function readCalBooking(data: unknown): CalBooking {
  if (!data || typeof data !== "object") return {};
  const d = data as Record<string, unknown>;
  const nested = d.booking && typeof d.booking === "object" ? (d.booking as Record<string, unknown>) : {};
  const startTime = isoTime(d.startTime) ?? isoTime(nested.startTime) ?? isoTime(d.date);
  let endTime = isoTime(d.endTime) ?? isoTime(nested.endTime);
  const minutes = typeof d.duration === "number" ? d.duration : Number(d.duration);
  if (!endTime && startTime && Number.isFinite(minutes) && minutes > 0 && minutes <= 24 * 60) {
    endTime = new Date(Date.parse(startTime) + minutes * 60_000).toISOString();
  }
  const out: CalBooking = {};
  const uid = cleanUid(d.uid) ?? cleanUid(nested.uid);
  if (uid) out.uid = uid;
  if (startTime) out.startTime = startTime;
  if (endTime) out.endTime = endTime;
  return out;
}

export function mergeBooking(a: CalBooking, b: CalBooking): CalBooking {
  return { uid: a.uid ?? b.uid, startTime: a.startTime ?? b.startTime, endTime: a.endTime ?? b.endTime };
}

export function isComplete(b: CalBooking): boolean {
  return Boolean(b.uid && b.startTime);
}

/** How long to wait for Cal's second message when the first one is missing the uid or start time. */
export const BOOKING_WAIT_MS = 1500;

type Timers = {
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
};

/**
 * Collects Cal's booking messages and calls `onBooking` exactly once: as soon as it has the uid
 * and start time, or after `waitMs` with whatever it has.
 */
export function createBookingCollector(
  onBooking: (booking: CalBooking) => void,
  timers: Timers,
  waitMs: number = BOOKING_WAIT_MS
) {
  let booking: CalBooking = {};
  let done = false;
  let timer: unknown = null;
  const finish = () => {
    if (done) return;
    done = true;
    if (timer !== null) timers.clearTimer(timer);
    onBooking(booking);
  };
  return {
    receive(data: unknown) {
      if (done) return;
      booking = mergeBooking(booking, readCalBooking(data));
      if (isComplete(booking)) finish();
      else if (timer === null) timer = timers.setTimer(finish, waitMs);
    },
    /** Stop without acting (component unmounted). */
    cancel() {
      done = true;
      if (timer !== null) timers.clearTimer(timer);
    },
    get done() {
      return done;
    },
  };
}
