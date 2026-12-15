/* eslint-disable @typescript-eslint/no-explicit-any */
import { beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";

// libphonenumber-js isn't installed in this test sandbox; the handler only needs a normalizer.
mock.module("../src/lib/phone.js", () => ({
  toE164: (p?: string) => (p && /^\+\d{8,15}$/.test(p.trim()) ? p.trim() : undefined),
}));

let handler: (req: unknown, res: unknown) => Promise<unknown>;
let resolveGrade: (body: Record<string, unknown>) => { leadGrade?: number; leadGradeReasons?: string[] };

type Call = { url: string; body: Record<string, any> };
let calls: Call[] = [];

beforeAll(async () => {
  process.env.FUNNEL_ID = "funnel-test";
  process.env.API_BASE_URL = "https://sweep.test";
  process.env.LEAD_API_URL = "https://closeloop.test";
  process.env.LEAD_API_SECRET = "s";
  delete process.env.VERCEL;
  const mod = await import("../api/quiz-submit.ts");
  handler = mod.default as typeof handler;
  resolveGrade = mod.resolveGrade as typeof resolveGrade;
});

beforeEach(() => {
  calls = [];
  (globalThis as any).fetch = async (url: string, init: { body: string }) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  console.log = () => {};
  console.warn = () => {};
});

function res() {
  const r: any = { statusCode: 0, json: undefined, headers: {} };
  r.status = (c: number) => { r.statusCode = c; return r; };
  r.json = (b: unknown) => { r.body = b; return r; };
  r.end = () => r;
  r.setHeader = () => r;
  return r;
}

function submit(over: Record<string, any> = {}) {
  const qa = {
    culturalFoods: { prompt: "Are you Southeast Asian?", code: over.sea ?? "yes", label: "Yes" },
    readiness: { prompt: "How ready are you?", code: over.readiness ?? "ready-now", label: "x" },
    situation: { prompt: "Challenge?", code: "time", label: "Finding the time" },
    goal: { prompt: "Goal?", code: "", label: "Lose 20" },
  };
  const body: Record<string, any> = {
    name: "Ana Cruz", email: "ana@x.com", phone: "+15551234567", social: "@ana",
    occupation: over.occupation ?? "Nurse", age: over.age ?? "30", priorAttempts: "Gym",
    leadStatus: "qualified", formId: "root-quiz", sessionId: over.sessionId ?? "s1", visitorId: "v1",
    idempotencyKey: `form_submit_${over.sessionId ?? "s1"}`, quizAnswers: qa,
    culturalFoods_code: over.sea ?? "yes", readiness_code: over.readiness ?? "ready-now",
    leadGrade: over.leadGrade, leadGradeReasons: over.leadGradeReasons,
  };
  if (over.partial) {
    body.partial = true;
    delete body.culturalFoods_code; delete body.readiness_code; delete body.name; delete body.email; delete body.phone;
  }
  return body;
}

const sweepLead = (c = calls) => c.find((x) => x.url.endsWith("/funnels/leads"))!;
const sweepEvent = (c = calls) => c.find((x) => x.url.endsWith("/funnels/events"));
const closeLoop = (c = calls) => c.find((x) => x.url.startsWith("https://closeloop.test"));

describe("every lead is saved to Sweep OS with its grade", () => {
  test.each([
    [{ age: "30" }, 4, []],
    [{ age: "40" }, 3, ["Age 40 outside typical 27-35"]],
    [{ age: "50" }, 2, ["Age 50 outside 25-45"]],
    [{ sea: "no", readiness: "ready-30-days" }, 1, ["Not Southeast Asian", "Ready in 30 days"]],
    [{ readiness: "just-curious" }, 1, ["Just curious"]],
    [{ occupation: "Unemployed" }, 2, ["No current income listed"]],
  ])("%p -> grade %d", async (over, grade, reasons) => {
    const r = res();
    await handler({ method: "POST", body: submit(over), headers: {} }, r);
    expect(r.statusCode).toBe(200);
    const lead = sweepLead();
    expect(lead.body.quiz_answers["Lead grade"]).toBe(String(grade));
    if ((reasons as string[]).length) expect(lead.body.quiz_answers["Lead grade reasons"]).toBe((reasons as string[]).join("; "));
    else expect(lead.body.quiz_answers["Lead grade reasons"]).toBeUndefined();
    expect(lead.body.email).toBe("ana@x.com");
    expect(sweepEvent()!.body.metadata.leadGrade).toBe(grade);
  });

  test("the server's grade wins over a wrong or missing browser grade", async () => {
    for (const leadGrade of [4, 1, undefined, 9, "4"]) {
      calls = [];
      await handler({ method: "POST", body: submit({ age: "50", leadGrade }), headers: {} }, res());
      expect(sweepLead().body.quiz_answers["Lead grade"]).toBe("2");
    }
  });

  test("partial (Instagram step) leads are graded from quizAnswers codes", async () => {
    const r = res();
    await handler({ method: "POST", body: submit({ partial: true, age: "33" }), headers: {} }, r);
    expect(r.statusCode).toBe(200);
    expect(sweepLead().body.quiz_answers["Lead grade"]).toBe("4");
    expect(closeLoop()).toBeUndefined();
  });

  test("an old page with no answer codes keeps a valid browser grade, else no grade", () => {
    expect(resolveGrade({ leadGrade: 3, leadGradeReasons: ["x"] })).toEqual({ leadGrade: 3, leadGradeReasons: ["x"] });
    expect(resolveGrade({ leadGrade: 7 })).toEqual({});
    expect(resolveGrade({})).toEqual({});
  });

  test("grade stays out of the CloseLoop AI setter's fields", async () => {
    await handler({ method: "POST", body: submit({ age: "50" }), headers: {} }, res());
    const cl = closeLoop()!;
    expect(JSON.stringify(cl.body)).not.toContain("Lead grade");
    expect(cl.body.fields.Age).toBe("50");
  });

  test("calendar/lead status logic is unchanged (CloseLoop still told qualified)", async () => {
    await handler({ method: "POST", body: submit({ age: "50" }), headers: {} }, res());
    expect(closeLoop()!.body.context.lead_status).toBe("qualified");
  });

  test("non-array reasons from an old page are ignored", async () => {
    calls = [];
    const body = { ...submit(), culturalFoods_code: undefined, readiness_code: undefined, quizAnswers: {}, leadGrade: 3, leadGradeReasons: "bad" };
    await handler({ method: "POST", body, headers: {} }, res());
    expect(sweepLead().body.quiz_answers["Lead grade"]).toBe("3");
    expect(sweepLead().body.quiz_answers["Lead grade reasons"]).toBeUndefined();
  });

  test("reasons are capped at 300 characters", async () => {
    // only reachable via the old-page fallback, where reasons come from the browser
    const r = resolveGrade({ leadGrade: 2, leadGradeReasons: ["y".repeat(1000)] });
    expect(r.leadGrade).toBe(2);
    calls = [];
    const body = { ...submit(), culturalFoods_code: undefined, readiness_code: undefined, quizAnswers: {}, leadGrade: 2, leadGradeReasons: ["y".repeat(1000)] };
    await handler({ method: "POST", body, headers: {} }, res());
    expect(sweepLead().body.quiz_answers["Lead grade reasons"].length).toBe(300);
  });
});

describe("concurrent submits", () => {
  test("100 simultaneous submits each save their own grade with no cross-talk", async () => {
    const ages = Array.from({ length: 100 }, (_, i) => String(20 + (i % 30)));
    const per: Record<string, Call[]> = {};
    (globalThis as any).fetch = async (url: string, init: { body: string }) => {
      const body = JSON.parse(init.body);
      const sid = body.session_id ?? body.phone;
      await new Promise((r) => setTimeout(r, Math.random() * 10)); // out-of-order responses
      (per[sid] ||= []).push({ url, body });
      return new Response("{}", { status: 200 });
    };
    await Promise.all(ages.map((age, i) =>
      handler({ method: "POST", body: { ...submit({ age, sessionId: `s${i}` }), phone: `+1555000${String(i).padStart(4, "0")}` }, headers: {} }, res())
    ));
    const want = (a: number) => (a >= 27 && a <= 35 ? "4" : a >= 25 && a <= 45 ? "3" : "2");
    ages.forEach((age, i) => {
      const lead = per[`s${i}`].find((c) => c.url.endsWith("/funnels/leads"))!;
      expect(lead.body.quiz_answers["Lead grade"]).toBe(want(Number(age)));
      expect(lead.body.quiz_answers.Age).toBe(age);
    });
  });
});

describe("request handling", () => {
  test("bad method / body", async () => {
    let r = res(); await handler({ method: "GET", headers: {} }, r); expect(r.statusCode).toBe(405);
    r = res(); await handler({ method: "POST", body: "{bad", headers: {} }, r); expect(r.statusCode).toBe(400);
    r = res(); await handler({ method: "POST", body: { quizAnswers: {} }, headers: {} }, r); expect(r.statusCode).toBe(400);
    r = res(); await handler({ method: "OPTIONS", headers: {} }, r); expect(r.statusCode).toBe(204);
  });
  test("Sweep outage asks the browser to retry and the retry carries the same grade", async () => {
    (globalThis as any).fetch = async (url: string, init: { body: string }) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return new Response("{}", { status: url.endsWith("/funnels/leads") ? 503 : 200 });
    };
    const r = res();
    await handler({ method: "POST", body: submit({ age: "30" }), headers: {} }, r);
    expect(r.statusCode).toBe(503);
    expect(sweepLead().body.quiz_answers["Lead grade"]).toBe("4");
  });
});
