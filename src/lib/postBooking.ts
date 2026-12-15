import { POST_BOOKING_EVENT_ID_PARAM, POST_BOOKING_URL } from "@/config/funnel";
import { currentClickId } from "@/lib/metaPixel";
import { getUtm } from "@/lib/sweep";

/**
 * The external post-booking page, with the landing UTMs, the fbclid and this booking's Schedule
 * event id carried over, so its own tracking can attribute the visit and, if it fires Schedule,
 * reuse the same event id instead of counting the booking a second time.
 */
export function externalPostBookingUrl(scheduleEventId?: string, base: string = POST_BOOKING_URL): string {
  const url = new URL(base);
  const utm = getUtm();
  if (utm) {
    for (const [name, value] of Object.entries(utm)) {
      if (value && !url.searchParams.has(`utm_${name}`)) url.searchParams.set(`utm_${name}`, value);
    }
  }
  const fbclid = currentClickId();
  if (fbclid && !url.searchParams.has("fbclid")) url.searchParams.set("fbclid", fbclid);
  if (scheduleEventId) url.searchParams.set(POST_BOOKING_EVENT_ID_PARAM, scheduleEventId);
  return url.toString();
}
