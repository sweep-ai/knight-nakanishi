/**
 * Lead grade, 1 (weakest) to 4 (best), from the quiz answers.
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

/** Accepted age range for a 3 or 4. */
export const TARGET_AGE = { min: 25, max: 45 } as const;
/** Knight's typical client age (Kai, Dec 15): a qualified lead in this range is a 4. */
export const CORE_AGE = { min: 27, max: 35 } as const;
/** Lowest grade that is reported to Meta as a Lead. */
export const PIXEL_MIN_GRADE: LeadGrade = 3;

const NO_INCOME = /(no job|unemployed|not working|jobless|can[’']?t work|cannot work|\bstudent\b)/i;

export type GradeInput = {
  southeastAsian: string;
  readiness: string;
  age: string;
  occupation: string;
  priorAttempts: string[];
};

export function gradeLead(input: GradeInput): { grade: LeadGrade; reasons: string[] } {
  if (input.readiness === "just-curious") return { grade: 1, reasons: ["Just curious"] };

  const reasons: string[] = [];
  const sea = input.southeastAsian === "yes";
  if (!sea) reasons.push("Not Southeast Asian");

  const ready = input.readiness === "ready-now" || input.readiness === "ready-this-week";
  if (!ready) reasons.push(input.readiness === "ready-30-days" ? "Ready in 30 days" : "Readiness not answered");

  const age = Number(input.age.trim());
  const ageOk = input.age.trim() !== "" && Number.isFinite(age) && age >= TARGET_AGE.min && age <= TARGET_AGE.max;
  if (!ageOk) reasons.push(`Age ${input.age.trim() || "missing"} outside ${TARGET_AGE.min}-${TARGET_AGE.max}`);

  const misses = [sea, ready, ageOk].filter((ok) => !ok).length;
  let grade: LeadGrade;
  if (misses === 0) {
    grade = age >= CORE_AGE.min && age <= CORE_AGE.max ? 4 : 3;
  } else {
    grade = misses === 1 ? 2 : 1;
  }

  if (grade > 2 && NO_INCOME.test(input.occupation)) {
    grade = 2;
    reasons.push("No current income listed");
  }
  return { grade, reasons };
}
