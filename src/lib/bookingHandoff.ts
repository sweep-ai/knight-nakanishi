import type { CalBooking } from "./calBooking";
import { reportSchedule } from "./metaPixel";
import { sendReliably } from "./outbox";

export type Applicant = { name?: string; email?: string; phone?: string };

/**
 * Everything a finished booking sends, in one place so it can be tested end to end:
 * one Meta Schedule (pixel + server, event id from Cal's booking uid) and the CloseLoop
 * "booked" hand-off with the call time and booking uid. Never throws.
 */
export function handOffBooking(
  booking: CalBooking,
  applicant: Applicant,
  timezone?: string
): { scheduleEventId?: string; closeLoopSent: boolean } {
  let scheduleEventId: string | undefined;
  try {
    scheduleEventId = reportSchedule(
      { uid: booking.uid, startTime: booking.startTime },
      { email: applicant.email, phone: applicant.phone, name: applicant.name }
    );
  } catch (error) {
    console.error("booking tracking:", error);
  }
  let closeLoopSent = false;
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
          timezone,
        },
        `closeloop_booked_${applicant.phone}_${booking.startTime ?? booking.uid ?? ""}`
      );
      closeLoopSent = true;
    }
  } catch (error) {
    console.error("closeloop-booked:", error);
  }
  return { scheduleEventId, closeLoopSent };
}
