export const API_BASE_URL =
  import.meta.env.VITE_API_BASE_URL || "https://api.sweepai.site";

export const FUNNEL_ID =
  import.meta.env.VITE_FUNNEL_ID || "f648cbee-0d37-4464-a0a5-3c8b349644d4";

export const CAL_LINK = "team/knight-fit/coaching-gameplan-call";

export const FORM_ID = "root-quiz";

/**
 * Where a lead goes, in the same tab, once a Cal.com booking completes.
 * The in-site /post-booking page stays in the codebase; set this to "/post-booking" to go back to it.
 */
export const POST_BOOKING_URL = "https://confirmation.elitefitcoaching.com/knight-nakanishi-vsl";

/**
 * URL parameter that carries the booking's Schedule event id to the external confirmation page.
 * This site sends Schedule (pixel + server) for every booking. If that page also fires Schedule, it must
 * pass this value as the pixel's eventID, or remove its Schedule, or Meta counts each booking twice.
 */
export const POST_BOOKING_EVENT_ID_PARAM = "event_id";

export const APPLICANT_STORAGE_KEY = "knight_applicant";

/** Names must match the Sweep OS Steps tab exactly. */
export const funnelEvent = {
  quizPageView: "quiz_page_view",
  quizStart: "quiz_start",
  formSubmit: "form_submit",
  bookingPageView: "booking_page_view",
  callBooked: "call_booked",
  postBookingView: "post_booking_view",
  quizStep: (n: number) => `quiz_step_${n}`,
} as const;
