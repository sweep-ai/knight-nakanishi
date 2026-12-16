import { useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { APPLICANT_STORAGE_KEY, CAL_LINK, POST_BOOKING_URL, funnelEvent } from "@/config/funnel";
import { reportSchedule } from "@/lib/metaPixel";
import { externalPostBookingUrl } from "@/lib/postBooking";
import { getSessionId, trackEvent } from "@/lib/sweep";
import { sendReliably } from "@/lib/outbox";
import { browserTimezone } from "@/lib/timezone";
import { createBookingCollector, type CalBooking } from "@/lib/calBooking";

const CAL_ORIGIN = "https://app.cal.com";
const CAL_NAMESPACE = "coaching-gameplan-call";
const CONTAINER_ID = "cal-booking-inline";

type CalFn = ((...args: unknown[]) => void) & {
  loaded?: boolean;
  ns?: Record<string, CalFn>;
  q?: unknown[];
};

declare global {
  interface Window {
    Cal?: CalFn;
  }
}

/** Standard Cal.com embed loader snippet, typed. */
function loadCal(): CalFn {
  if (window.Cal) return window.Cal;
  const cal: CalFn = function (...args: unknown[]) {
    const api = window.Cal as CalFn;
    if (!api.loaded) {
      api.ns = {};
      api.q = api.q || [];
      const script = document.createElement("script");
      script.src = `${CAL_ORIGIN}/embed/embed.js`;
      script.async = true;
      document.head.appendChild(script);
      api.loaded = true;
    }
    if (args[0] === "init") {
      const namespace = args[1];
      const queued: CalFn = function (...a: unknown[]) {
        (queued.q = queued.q || []).push(a);
      };
      if (typeof namespace === "string") {
        api.ns![namespace] = api.ns![namespace] || queued;
        (api.ns![namespace].q = api.ns![namespace].q || []).push(args);
        (api.q = api.q || []).push(["initNamespace", namespace]);
      } else {
        (api.q = api.q || []).push(args);
      }
      return;
    }
    (api.q = api.q || []).push(args);
  } as CalFn;
  window.Cal = cal;
  return cal;
}

/** Contact info saved by the quiz, used to prefill the Cal booking form. */
function readApplicant(): { name?: string; email?: string; phone?: string } {
  try {
    const raw = sessionStorage.getItem(APPLICANT_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as { name?: string; email?: string; phone?: string }) : {};
  } catch {
    return {};
  }
}

/** Cal phone fields expect E.164. Assume US for 10-digit numbers. */
function toE164(phone: string | undefined): string | undefined {
  if (!phone) return undefined;
  const digits = phone.replace(/\D/g, "");
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length >= 11) return `+${digits}`;
  return undefined;
}

/** Time for the tracking requests to leave the browser before the tab moves to another site. */
const EXTERNAL_REDIRECT_DELAY_MS = 500;

let calPreloadStarted = false;

/** Warm the Cal script and calendar assets while the quiz is still on screen. */
export function preloadCalBooking() {
  if (calPreloadStarted) return;
  calPreloadStarted = true;
  const Cal = loadCal();
  Cal("init", CAL_NAMESPACE, { origin: CAL_ORIGIN });
  const ns = Cal.ns?.[CAL_NAMESPACE];
  ns?.("preload", { calLink: CAL_LINK });
}

const CalBookingEmbed = () => {
  const navigate = useNavigate();
  const routed = useRef(false);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const Cal = loadCal();
    Cal("init", CAL_NAMESPACE, { origin: CAL_ORIGIN });
    const ns = Cal.ns![CAL_NAMESPACE] as CalFn;

    const goPostBooking = (booking: CalBooking) => {
      if (routed.current) return;
      routed.current = true;
      const redirectsInSite = POST_BOOKING_URL.startsWith("/");
      const applicant = readApplicant();
      let scheduleEventId: string | undefined;
      try {
        const sessionId = getSessionId();
        void trackEvent(
          funnelEvent.callBooked,
          { page_id: "booking" },
          `${funnelEvent.callBooked}_${sessionId}`,
          { keepalive: true }
        );
        // One Schedule per booking from this site on every route: pixel + server, one event id
        // (from Cal's booking uid) so Meta keeps one, with the lead's email, phone and click id.
        scheduleEventId = reportSchedule(
          { uid: booking.uid, startTime: booking.startTime },
          { email: applicant.email, phone: applicant.phone, name: applicant.name }
        );
      } catch (error) {
        console.error("booking tracking:", error);
      }
      // Move the lead to CloseLoop's "booked" scenario with the call time. If the time is still
      // missing, the server looks it up from Cal by the booking uid. The outbox resends until
      // the server confirms.
      try {
        if (applicant.phone) {
          sendReliably(
            "/api/closeloop-booked",
            {
              name: applicant.name,
              email: applicant.email,
              phone: applicant.phone,
              callStart: booking.startTime,
              callEnd: booking.endTime,
              bookingUid: booking.uid,
              timezone: browserTimezone(),
            },
            `closeloop_booked_${applicant.phone}_${booking.startTime ?? booking.uid ?? ""}`
          );
        }
      } catch (error) {
        console.error("closeloop-booked:", error);
      }
      if (redirectsInSite) {
        navigate(POST_BOOKING_URL, { replace: true });
        return;
      }
      // Same tab, replacing the quiz in history so Back doesn't reopen the calendar.
      const target = externalPostBookingUrl(scheduleEventId);
      window.setTimeout(() => window.location.replace(target), EXTERNAL_REDIRECT_DELAY_MS);
    };

    // Cal sends the deprecated bookingSuccessful (no uid or start time) and bookingSuccessfulV2
    // (uid, startTime, endTime) for the same booking. Merge both, and act once the record is
    // complete or after a short wait, so the call time is never dropped.
    const collector = createBookingCollector(goPostBooking, {
      setTimer: (fn, ms) => window.setTimeout(fn, ms),
      clearTimer: (handle) => window.clearTimeout(handle as number),
    });
    const onBookingMessage = (e?: { detail?: { data?: unknown } }) => collector.receive(e?.detail?.data);
    const successActions = ["bookingSuccessfulV2", "bookingSuccessful"] as const;
    for (const action of successActions) {
      ns("on", { action, callback: onBookingMessage });
    }

    // Hide the loading state once the calendar has rendered (or failed, so it never hangs).
    const markReady = () => setReady(true);
    const readyActions = ["linkReady", "linkFailed"] as const;
    for (const action of readyActions) {
      ns("on", { action, callback: markReady });
    }
    const readyFallback = window.setTimeout(markReady, 8000);

    const applicant = readApplicant();
    const phone = toE164(applicant.phone);
    const prefill: Record<string, string> = {};
    if (applicant.name?.trim()) prefill.name = applicant.name.trim();
    if (applicant.email?.trim()) prefill.email = applicant.email.trim();
    if (phone) {
      prefill.smsReminderNumber = phone; // "text notifications" field
      prefill.attendeePhoneNumber = phone; // plain phone field, if enabled
    }

    ns("inline", {
      elementOrSelector: `#${CONTAINER_ID}`,
      config: { layout: "month_view", ...prefill },
      calLink: CAL_LINK,
    });
    ns("ui", { hideEventTypeDetails: false, layout: "month_view" });

    return () => {
      for (const action of successActions) {
        ns("off", { action, callback: onBookingMessage });
      }
      collector.cancel();
      for (const action of readyActions) {
        ns("off", { action, callback: markReady });
      }
      window.clearTimeout(readyFallback);
    };
  }, [navigate]);

  return (
    <div className="relative w-full">
      <div
        id={CONTAINER_ID}
        className="block w-full bg-card"
        style={{ width: "100%", minHeight: "700px", overflow: "auto" }}
      />
      {!ready && (
        <div
          className="pointer-events-none absolute inset-0 flex flex-col items-center justify-start gap-3 bg-card pt-24 text-muted-foreground"
          role="status"
          aria-live="polite"
        >
          <Loader2 className="h-7 w-7 animate-spin text-accent" aria-hidden />
          <span className="text-sm">Loading available times…</span>
        </div>
      )}
    </div>
  );
};

export default CalBookingEmbed;
