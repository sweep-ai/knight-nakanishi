/**
 * Lead grade, 1 (weakest) to 4 (best), from the quiz answers. Pure and stateless: the same
 * answers always give the same grade, in the browser and on the server.
 *
 * Only grades 3 and 4 are sent to Meta as a Lead, so the Lead-optimized ad sets learn from
 * the people Knight wants more of. Every lead is still saved with its grade in Sweep OS.
 *
 * Core checks: Southeast Asian, ready to start within a week, age 25-45.
 *   - "Just curious"                          -> 1
 *   - all 3 checks pass                       -> 4 if age is in the typical 27-35 range, else 3
 *   - 1 check fails                           -> 2
 *   - 2 or more fail                          -> 1
 *   - no income listed for work (no job, unemployed, can't work, student) caps the grade at 2
 */
export type LeadGrade = 1 | 2 | 3 | 4;

/** Accepted age range for a 3 or 4 (Kai's split rule, Dec 15). */
export const TARGET_AGE = { min: 25, max: 45 } as const;
/** Knight's typical client age: a qualified lead in this range is a 4. */
export const CORE_AGE = { min: 27, max: 35 } as const;
/** Lowest grade that is reported to Meta as a Lead. */
export const PIXEL_MIN_GRADE: LeadGrade = 3;

const NO_INCOME =
  /(\bno (job|work|income)\b|\bunemployed\b|\bnot (currently )?(working|employed)\b|\bjobless\b|\bbetween jobs\b|\blaid off\b|\bcan[’']?t work\b|\bcannot work\b|\bunable to work\b|\bstudents?\b)/i;

/** Readiness codes that count as "ready within a week". */
const READY = new Set(["ready-now", "ready-this-week"]);

export type GradeInput = {
  /** culturalFoods answer code: "yes" | "no" */
  southeastAsian?: string | null;
  /** readiness answer code: "ready-now" | "ready-this-week" | "ready-30-days" | "just-curious" */
  readiness?: string | null;
  /** age as typed */
  age?: string | number | null;
  /** work answer as typed */
  occupation?: string | null;
};

export type GradeResult = { grade: LeadGrade; reasons: string[] };

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** Whole or decimal age as typed (e.g. "28", " 28 ", "28.5"); anything else is unreadable. */
export function parseAge(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? value : null;
  const raw = text(value);
  if (!/^\d{1,3}(\.\d+)?$/.test(raw)) return null;
  return Number(raw);
}

export function isGrade(value: unknown): value is LeadGrade {
  return value === 1 || value === 2 || value === 3 || value === 4;
}

export function gradeLead(input: GradeInput): GradeResult {
  const readiness = text(input.readiness).toLowerCase();
  if (readiness === "just-curious") return { grade: 1, reasons: ["Just curious"] };

  const reasons: string[] = [];
  const sea = text(input.southeastAsian).toLowerCase() === "yes";
  if (!sea) reasons.push(text(input.southeastAsian) ? "Not Southeast Asian" : "Southeast Asian not answered");

  const ready = READY.has(readiness);
  if (!ready) reasons.push(readiness === "ready-30-days" ? "Ready in 30 days" : "Readiness not answered");

  const age = parseAge(input.age);
  const ageOk = age !== null && age >= TARGET_AGE.min && age <= TARGET_AGE.max;
  if (!ageOk) {
    reasons.push(age === null ? "Age missing or unreadable" : `Age ${age} outside ${TARGET_AGE.min}-${TARGET_AGE.max}`);
  }

  const misses = [sea, ready, ageOk].filter((ok) => !ok).length;
  let grade: LeadGrade;
  if (misses === 0) {
    grade = age !== null && age >= CORE_AGE.min && age <= CORE_AGE.max ? 4 : 3;
    if (grade === 3) reasons.push(`Age ${age} outside typical ${CORE_AGE.min}-${CORE_AGE.max}`);
  } else {
    grade = misses === 1 ? 2 : 1;
  }

  if (grade > 2 && NO_INCOME.test(text(input.occupation))) {
    grade = 2;
    reasons.push("No current income listed");
  }
  return { grade, reasons };
}
