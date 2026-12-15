import type { VercelRequest, VercelResponse } from "@vercel/node";
import { enqueueCloseLoop, flatFields, needsClientRetry, toE164 } from "./_closeloop.js";
import { gradeLead, isGrade } from "../src/lib/leadGrade.js";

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
  /** 1-4 from src/lib/leadGrade.ts; only 3-4 were sent to Meta as a Lead. */
  leadGrade?: number;
  leadGradeReasons?: string[];
  formId?: string;
  /** Sweep step event_name the visitor had reached when this was sent. */
  stepReached?: string;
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
  whyNow?: string;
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

const validGrade = isGrade;

function answerCode(body: QuizSubmitBody, key: "culturalFoods" | "readiness"): string {
  const top = body[`${key}_code`];
  if (typeof top === "string" && top.trim()) return top.trim();
  const entry = body.quizAnswers?.[key];
  if (entry && typeof entry === "object") {
    const code = (entry as { code?: unknown }).code;
    if (typeof code === "string") return code.trim();
  }
  return "";
}

/**
 * The grade saved with the lead. Recomputed here from the raw answers, so the stored grade is
 * right even if the browser ran an older page or sent a bad value. Falls back to the browser's
 * grade only if the answers needed to grade are missing.
 */
export function resolveGrade(body: QuizSubmitBody): { leadGrade?: number; leadGradeReasons?: string[] } {
  const sea = answerCode(body, "culturalFoods");
  const readiness = answerCode(body, "readiness");
  const qa = body.quizAnswers || {};
  const age = body.age ?? (typeof qa.age === "string" ? qa.age : undefined);
  const occupation = body.occupation ?? (typeof qa.occupation === "string" ? qa.occupation : undefined);
  if (!sea && !readiness) {
    return isGrade(body.leadGrade) ? { leadGrade: body.leadGrade, leadGradeReasons: body.leadGradeReasons } : {};
  }
  const { grade, reasons } = gradeLead({ southeastAsian: sea, readiness, age, occupation });
  if (isGrade(body.leadGrade) && body.leadGrade !== grade) {
    console.warn("LEAD_GRADE_MISMATCH browser", body.leadGrade, "server", grade);
  }
  return { leadGrade: grade, leadGradeReasons: reasons };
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
        ...(validGrade(body.leadGrade) ? { leadGrade: body.leadGrade } : {}),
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

/** Quiz answers keyed by readable question text (used by the Sweep lead and CloseLoop). */
function quizAnswerFields(body: QuizSubmitBody): Record<string, string> {
  const qa = body.quizAnswers || {};
  const answers: Record<string, string> = {};
  for (const key of ["culturalFoods", "situation", "goal", "whyNow", "readiness"] as const) {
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
  if (validGrade(body.leadGrade)) answers["Lead grade"] = String(body.leadGrade);
  const gradeReasons = Array.isArray(body.leadGradeReasons)
    ? body.leadGradeReasons.filter((r): r is string => typeof r === "string" && r.trim() !== "")
    : [];
  if (gradeReasons.length) answers["Lead grade reasons"] = gradeReasons.join("; ").slice(0, 300);
  if (body.notes) answers.Notes = body.notes;
  return answers;
}

// Sweep OS lead (Client Board). Called on the Instagram slide (partial) and again on the full submit.
// Both calls carry the same session_id/visitor_id and the full answer set so far, so Sweep merges them
// into one capture: quiz_answers is replaced wholesale on each call, never key-merged.
async function forwardSweepLead(body: QuizSubmitBody) {
  const { apiBase, funnelId } = sweepConfig();
  if (!funnelId) return { skipped: true as const, reason: "FUNNEL_ID missing" };

  const { firstName, lastName } = splitName(body.name || "");
  const { Notes: _notes, ...answers } = quizAnswerFields(body);
  const utm = body.utm && Object.values(body.utm).some((value) => value?.trim()) ? body.utm : undefined;
  const contact = definedFields({
    name: body.name,
    first_name: firstName,
    last_name: lastName,
    email: body.email,
    phone: body.partial ? undefined : toE164(body.phone, body.timezone) || body.phone,
    instagram: body.social,
  });

  const res = await fetch(`${apiBase}/funnels/leads`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": "KnightFitFunnel/1.0" },
    body: JSON.stringify({
      funnel_id: funnelId,
      session_id: body.sessionId,
      visitor_id: body.visitorId,
      ...contact,
      source: "quiz",
      funnel_step_reached: body.stepReached || (body.partial ? undefined : "form_submit"),
      quiz_answers: answers,
      ...(utm ? { utm } : {}),
      // Notes are appended on every update, so only the full submit writes one.
      ...(!body.partial && body.notes ? { notes: body.notes } : {}),
    }),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

/** True when Sweep did not take the lead for a reason a resend can fix (outage, network, 5xx). */
function sweepNeedsRetry(outcome: { ok?: boolean; status?: number; skipped?: boolean; error?: string }): boolean {
  if (outcome.skipped || outcome.ok) return false;
  if (typeof outcome.status !== "number") return true; // threw before a response
  return outcome.status >= 500 || outcome.status === 408 || outcome.status === 429;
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
  const {
    "Lead status": _status,
    "Lead grade": _grade,
    "Lead grade reasons": _gradeReasons,
    Notes: _notes,
    ...answers
  } = quizAnswerFields(body);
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

  body = { ...body, ...resolveGrade(body) };

  // Partial lead (Instagram slide, before contact info): Sweep lead only.
  // No form_submit event or CloseLoop yet, those need email/phone and fire on the full submit.
  if (body.partial) {
    if (!body.social?.trim()) {
      return res.status(400).json({ error: "social required for partial submit" });
    }
    const sweepLead = await forwardSweepLead(body).catch((e) => ({
      ok: false,
      error: e instanceof Error ? e.message : "sweep lead failed",
    }));
    console.log("quiz-submit partial results", JSON.stringify({ sweepLead }));
    if (sweepNeedsRetry(sweepLead)) {
      console.error("SWEEP_LEAD_NOT_DELIVERED asking browser to retry", JSON.stringify(sweepLead));
      return res.status(503).json({ ok: false, retry: true, partial: true, results: { sweepLead } });
    }
    return res.status(200).json({ ok: true, partial: true, results: { sweepLead } });
  }

  if (!body.email?.trim() && !body.phone?.trim()) {
    return res.status(400).json({ error: "email or phone required" });
  }

  const results = {
    sweepEvent: await forwardSweepEvent(body).catch((e) => ({
      ok: false,
      error: e instanceof Error ? e.message : "sweep event failed",
    })),
    sweepLead: await forwardSweepLead(body).catch((e) => ({
      ok: false,
      error: e instanceof Error ? e.message : "sweep lead failed",
    })),
    closeLoop: await forwardCloseLoop(body).catch((e) => ({
      ok: false,
      error: e instanceof Error ? e.message : "closeloop failed",
    })),
  };

  console.log("quiz-submit results", JSON.stringify(results));

  // The browser outbox resends on 503. A resend is safe: the CloseLoop queue drops a repeated
  // idempotency key, the Sweep event is keyed too, and Sweep merges a repeated lead into one capture.
  const closeLoopRetry = needsClientRetry(results.closeLoop);
  const sweepRetry = sweepNeedsRetry(results.sweepLead);
  if (closeLoopRetry || sweepRetry) {
    if (closeLoopRetry) console.error("CLOSELOOP_NOT_DELIVERED asking browser to retry", JSON.stringify(results.closeLoop));
    if (sweepRetry) console.error("SWEEP_LEAD_NOT_DELIVERED asking browser to retry", JSON.stringify(results.sweepLead));
    return res.status(503).json({ ok: false, retry: true, results });
  }
  return res.status(200).json({ ok: true, results });
}
