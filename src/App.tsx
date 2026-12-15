import { useEffect } from "react";
import { Toaster } from "@/components/ui/toaster";
import { Toaster as Sonner } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Routes, Route, useLocation } from "react-router-dom";
import { flushOutbox } from "@/lib/outbox";
import { captureClickId } from "@/lib/metaPixel";
import Index from "./pages/Index";
import Whop from "./pages/Whop";
import { FilipinaLanding, ThaiLaoLanding } from "./pages/AudienceLandings";
import BookingPage from "./pages/BookingPage";
import PostBookingPage from "./pages/PostBookingPage";
import Cookbook from "./pages/Cookbook";
import Privacy from "./pages/Privacy";
import Terms from "./pages/Terms";
import NotFound from "./pages/NotFound";

const queryClient = new QueryClient();

const ScrollToTop = () => {
  const { pathname, hash } = useLocation();

  useEffect(() => {
    if (hash) {
      const el = document.getElementById(hash.slice(1));
      if (el) {
        el.scrollIntoView({ behavior: "smooth" });
        return;
      }
    }
    window.scrollTo({ top: 0, left: 0, behavior: "auto" });
  }, [pathname, hash]);

  return null;
};

// Keep the ad click id from the landing URL, then resend anything a previous visit could not deliver.
if (typeof window !== "undefined") {
  captureClickId();
  flushOutbox();
}

const App = () => (
  <QueryClientProvider client={queryClient}>
    <TooltipProvider>
      <Toaster />
      <Sonner />
      <BrowserRouter>
        <ScrollToTop />
        <Routes>
          <Route path="/" element={<Index />} />
          <Route path="/filipina" element={<FilipinaLanding />} />
          <Route path="/thai-lao" element={<ThaiLaoLanding />} />
          <Route path="/whop" element={<Whop />} />
          <Route path="/booking" element={<BookingPage />} />
          <Route path="/post-booking" element={<PostBookingPage />} />
          <Route path="/cookbook" element={<Cookbook />} />
          <Route path="/privacy" element={<Privacy />} />
          <Route path="/tos" element={<Terms />} />
          <Route path="*" element={<NotFound />} />
        </Routes>
      </BrowserRouter>
    </TooltipProvider>
  </QueryClientProvider>
);

export default App;
