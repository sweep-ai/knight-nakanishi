import type { VercelRequest, VercelResponse } from "@vercel/node";
import { enqueueCloseLoop, flatFields, needsClientRetry, toE164 } from "./_closeloop.js";

const WARM_LEAD_TAG = "warm lead";

function env(name: string, fallback = ""): string {
  return (process.env[name] || fallback).trim();
}

function sweepConfig() {
  return {
    apiBase: env("API_BASE_URL") || env("VITE_API_BASE_URL") || "https://api.sweepai.site",
    funnelId: env("FUNNEL_ID") || env("VITE_FUNNEL_ID"),
  };
}

function splitName(fullName: string): {
  firstName?: string;
  lastName?: string;
} {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return {};
  if (parts.length === 1) return { firstName: parts[0] };
  return { firstName: parts[0], lastName: parts.slice(1).join(" ") };
}

type QuizSubmitBody = {
  partial?: boolean;
  name?: string;
  email?: string;
  phone?: string;
  social?: string;
  occupation?: string;
  age?: string;
  priorAttempts?: string;
  leadStatus?: string;
  dqReason?: string | null;
  formId?: string;
  timezone?: string;
  visitorId?: string;
  sessionId?: string;
  idempotencyKey?: string;
  quizAnswers?: Record<string, unknown>;
  notes?: string;
  culturalFoods?: string;
  culturalFoods_code?: string;
  situation?: string;
  situation_code?: string;
  goal?: string;
  goal_code?: string;
  readiness?: string;
  readiness_code?: string;
  utm?: {
    source?: string;
    medium?: string;
    campaign?: string;
    term?: string;
    content?: string;
  };
  pageUrl?: string;
  pageTitle?: string;
};

function definedFields(fields: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!trimmed) continue;
    out[key] = trimmed;
  }
  return out;
}

function answerPair(entry: unknown): { prompt?: string; label?: string } {
  if (!entry || typeof entry !== "object") return {};
  const row = entry as { prompt?: unknown; label?: unknown };
  return {
    prompt: typeof row.prompt === "string" ? row.prompt : undefined,
    label: typeof row.label === "string" ? row.label : undefined,
  };
}

async function forwardSweepEvent(body: QuizSubmitBody) {
  const { apiBase, funnelId } = sweepConfig();
  if (!funnelId) return { skipped: true, reason: "FUNNEL_ID missing" };

  const res = await fetch(`${apiBase}/funnels/events`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      funnel_id: funnelId,
      event_name: "form_submit",
      visitor_id: body.visitorId || `visitor_server_${Date.now()}`,
      session_id: body.sessionId || `session_server_${Date.now()}`,
      idempotency_key: body.idempotencyKey,
      metadata: {
        form_id: body.formId || "root-quiz",
        leadStatus: body.leadStatus,
        page_url: body.pageUrl,
        page_title: body.pageTitle,
        source: "quiz",
        ...(body.utm && Object.values(body.utm).some((value) => value?.trim()) ? { utm: body.utm } : {}),
      },
      event_timestamp: new Date().toISOString(),
    }),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

/** Quiz answers keyed by readable question text (used by the Sweep webhook and CloseLoop). */
function quizAnswerFields(body: QuizSubmitBody): Record<string, string> {
  const qa = body.quizAnswers || {};
  const answers: Record<string, string> = {};
  for (const key of ["culturalFoods", "situation", "goal", "readiness"] as const) {
    const { prompt, label } = answerPair(qa[key]);
    if (prompt && label) answers[prompt] = label;
  }
  const prior = body.priorAttempts || (typeof qa.priorAttempts === "string" ? qa.priorAttempts : "");
  if (prior.trim()) answers["What have you tried before?"] = prior.trim();
  const age = body.age || (typeof qa.age === "string" ? qa.age : "");
  if (age.trim()) answers.Age = age.trim();
  const work = body.occupation || (typeof qa.occupation === "string" ? qa.occupation : "");
  if (work.trim()) answers["What do you do for work?"] = work.trim();
  if (body.leadStatus) answers["Lead status"] = body.leadStatus;
  if (body.dqReason) answers["Disqualify reason"] = body.dqReason;
  if (body.notes) answers.Notes = body.notes;
  return answers;
}

async function forwardSweepWebhook(body: QuizSubmitBody) {
  const url = env("SWEEP_WEBHOOK_URL");
  if (!url) return { skipped: true, reason: "SWEEP_WEBHOOK_URL missing" };

  const { firstName, lastName } = splitName(body.name || "");
  const answers = quizAnswerFields(body);

  const payload = definedFields({
    name: body.name,
    first_name: firstName,
    last_name: lastName,
    email: body.email,
    phone: body.phone,
    instagram: body.social,
    visitor_id: body.visitorId,
    session_id: body.sessionId,
    utm_source: body.utm?.source,
    utm_medium: body.utm?.medium,
    utm_campaign: body.utm?.campaign,
    utm_term: body.utm?.term,
    utm_content: body.utm?.content,
    ...answers,
  });

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
    "User-Agent": "KnightFitFunnel/1.0",
  };
  if (body.idempotencyKey) headers["Idempotency-Key"] = body.idempotencyKey;

  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

// CloseLoop AI setter: every full quiz submit starts in "not_booked".
// Qualified leads see the calendar next; if they book, /api/closeloop-booked moves them to "booked".
// Disqualified leads never see the calendar, so the AI is told via context and speaks with them by text.
async function forwardCloseLoop(body: QuizSubmitBody) {
  // The form already sends E.164; normalizing again covers older cached pages.
  const phone = toE164(body.phone, body.timezone) || body.phone?.trim();
  if (!phone) return { skipped: true as const, reason: "phone missing" };

  const qualified = body.leadStatus === "qualified";
  const { firstName, lastName } = splitName(body.name || "");
  const { "Lead status": _status, Notes: _notes, ...answers } = quizAnswerFields(body);
  const fields = flatFields(
    {
      ...answers,
      Instagram: body.social,
      "UTM campaign": body.utm?.campaign,
      "UTM content": body.utm?.content,
    },
    1000
  );

  return enqueueCloseLoop({
    path: "/leads/inbound",
    key: `inbound_${phone}_${body.idempotencyKey || body.sessionId || ""}`,
    body: {
      phone,
      first_name: firstName,
      last_name: lastName,
      email: body.email?.trim() || undefined,
      source: `Funnel quiz – ${body.formId || "root-quiz"}`,
      scenario: "not_booked",
      fields,
      context: flatFields(
        {
          lead_status: qualified ? "qualified" : "not qualified",
          calendar_shown: qualified
            ? "yes, saw the booking calendar but has not booked yet"
            : "no, did not get access to the booking calendar",
          not_qualified_reason: qualified ? undefined : body.dqReason || undefined,
        },
        500
      ),
    },
  });
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method === "OPTIONS") {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    return res.status(204).end();
  }

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  let body: QuizSubmitBody;
  try {
    body = (typeof req.body === "string" ? JSON.parse(req.body) : req.body) || {};
  } catch {
    return res.status(400).json({ error: "Invalid JSON body" });
  }

  // Partial lead (Instagram slide, before contact info): Sweep webhook only.
  // No form_submit event or CloseLoop yet, those need email/phone and fire on the full submit.
  if (body.partial) {
    if (!body.social?.trim()) {
      return res.status(400).json({ error: "social required for partial submit" });
    }
    const sweepWebhook = await forwardSweepWebhook(body).catch((e) => ({
      ok: false,
      error: e instanceof Error ? e.message : "sweep webhook failed",
    }));
    console.log("quiz-submit partial results", JSON.stringify({ sweepWebhook }));
    return res.status(200).json({ ok: true, partial: true, results: { sweepWebhook } });
  }

  if (!body.email?.trim() && !body.phone?.trim()) {
    return res.status(400).json({ error: "email or phone required" });
  }

  const results = {
    sweepEvent: await forwardSweepEvent(body).catch((e) => ({
      ok: false,
      error: e instanceof Error ? e.message : "sweep event failed",
    })),
    sweepWebhook: await forwardSweepWebhook(body).catch((e) => ({
      ok: false,
      error: e instanceof Error ? e.message : "sweep webhook failed",
    })),
    closeLoop: await forwardCloseLoop(body).catch((e) => ({
      ok: false,
      error: e instanceof Error ? e.message : "closeloop failed",
    })),
  };

  console.log("quiz-submit results", JSON.stringify(results));

  if (!body.partial && needsClientRetry(results.closeLoop)) {
    // Neither the queue nor CloseLoop took the lead: the browser outbox resends it.
    console.error("CLOSELOOP_NOT_DELIVERED asking browser to retry", JSON.stringify(results.closeLoop));
    return res.status(503).json({ ok: false, retry: true, results });
  }
  return res.status(200).json({ ok: true, results });
}
