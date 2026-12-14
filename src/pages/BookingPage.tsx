import { useEffect } from "react";
import BookingIntro, { BOOKING_CALENDAR_ID } from "@/components/BookingIntro";
import CalBookingEmbed from "@/components/CalBookingEmbed";
import Footer from "@/components/Footer";
import ScrollingBanner from "@/components/ScrollingBanner";
import { funnelEvent } from "@/config/funnel";
import { replayMeta } from "@/lib/metaPixel";
import { getSessionId, trackEvent } from "@/lib/sweep";

const BookingPage = () => {
  useEffect(() => {
    replayMeta("Lead");
    const sessionId = getSessionId();
    void trackEvent(
      funnelEvent.bookingPageView,
      { page_id: "booking" },
      `${funnelEvent.bookingPageView}_${sessionId}`
    );
  }, []);

  return (
    <main className="section-dark min-h-screen">
      <div className="container px-4 sm:px-6 py-10 sm:py-14">
        <div className="max-w-3xl mx-auto mb-8">
          <BookingIntro />
        </div>
        <div id={BOOKING_CALENDAR_ID} className="max-w-3xl mx-auto w-full scroll-mt-4">
          <CalBookingEmbed />
        </div>
      </div>
      <ScrollingBanner />
      <Footer />
    </main>
  );
};

export default BookingPage;
