import { ArrowRight, ArrowDown } from "lucide-react";

export const BOOKING_CALENDAR_ID = "booking-calendar";

const callCovers = [
  "Your goals, schedule, and the foods you already eat",
  "Whether online coaching with Knight is the right fit for you",
  "A custom plan built around your real circumstances",
];

/** Shown right above the Cal booking embed once a lead qualifies. */
const BookingIntro = () => {
  const scrollToCalendar = () => {
    document.getElementById(BOOKING_CALENDAR_ID)?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  return (
    <div className="text-center">
      <h2 className="font-display mb-5 sm:mb-6">
        <span className="block italic text-primary text-[2rem] sm:text-5xl md:text-6xl leading-none mb-1">
          Congrats you qualified!
        </span>
        <span className="block text-foreground text-[1.6rem] sm:text-4xl md:text-5xl leading-none">
          Book your free Gameplan call
        </span>
      </h2>

      <section
        aria-labelledby="booking-intro-title"
        className="rounded-2xl border border-primary/35 bg-white/[0.02] px-4 py-6 sm:px-8 sm:py-8"
      >
        <h3 id="booking-intro-title" className="font-display text-xl sm:text-3xl mb-2">
          But before you book...
        </h3>
        <p className="text-sm sm:text-base text-muted-foreground mb-5">
          Here is what the Gameplan call covers
        </p>
        <ul className="text-left mb-6">
          {callCovers.map((point) => (
            <li
              key={point}
              className="flex gap-3 border-t border-border py-3 text-sm sm:text-base text-foreground leading-snug"
            >
              <ArrowRight className="mt-0.5 h-4 w-4 sm:h-5 sm:w-5 shrink-0 text-primary" aria-hidden />
              <span>{point}</span>
            </li>
          ))}
        </ul>
        <p className="text-sm sm:text-base text-muted-foreground mb-6">
          The call is complimentary and lasts about 60 minutes on Google Meet. We&apos;re excited to help you
          reach your goals.
        </p>
        <button
          type="button"
          onClick={scrollToCalendar}
          className="inline-flex items-center gap-2 rounded-full border-2 border-primary px-7 py-3 text-xs sm:text-sm font-bold uppercase tracking-wider text-primary transition-colors hover:bg-primary hover:text-primary-foreground focus-visible:bg-primary focus-visible:text-primary-foreground focus-visible:outline-none"
        >
          Choose a time
          <ArrowDown className="h-4 w-4" aria-hidden />
        </button>
      </section>
    </div>
  );
};

export default BookingIntro;
