import { describe, expect, test } from "bun:test";
import { CORE_AGE, gradeLead, isGrade, parseAge, PIXEL_MIN_GRADE, TARGET_AGE } from "../src/lib/leadGrade";

// Independent reference of Kai's rubric, written from the spec rather than the code.
function expected(sea: string, readiness: string, age: number | null, noIncome: boolean): number {
  if (readiness === "just-curious") return 1;
  const checks = [sea === "yes", readiness === "ready-now" || readiness === "ready-this-week", age !== null && age >= 25 && age <= 45];
  const misses = checks.filter((ok) => !ok).length;
  let g = misses === 0 ? (age! >= 27 && age! <= 35 ? 4 : 3) : misses === 1 ? 2 : 1;
  if (g > 2 && noIncome) g = 2;
  return g;
}

const SEA = ["yes", "no", "", "YES", " yes "];
const READINESS = ["ready-now", "ready-this-week", "ready-30-days", "just-curious", "", "garbage"];
const AGES: [string, number | null][] = [
  ["17", 17], ["18", 18], ["24", 24], ["25", 25], ["26", 26], ["27", 27], ["30", 30], ["35", 35],
  ["35.5", 35.5], ["36", 36], ["44", 44], ["45", 45], ["45.1", 45.1], ["46", 46], ["67", 67], ["120", 120],
  [" 30 ", 30], ["030", 30], ["", null], ["abc", null], ["30s", null], ["0x1E", null], ["1e1", null],
  ["-30", null], ["Infinity", null], ["NaN", null], ["3000", null],
];
const OCCUPATIONS: [string, boolean][] = [
  ["Nurse", false], ["Retired", false], ["Business owner", false], ["", false], ["Studio manager", false],
  ["no job because i have a knee problem", true], ["Unemployed", true], ["I can’t work", true],
  ["I can't work", true], ["cant work", true], ["not working right now", true], ["Student", true],
  ["college students", true], ["between jobs", true], ["laid off", true], ["unable to work", true],
];

describe("gradeLead: every answer combination", () => {
  test(`matches the reference rubric for ${SEA.length * READINESS.length * AGES.length * OCCUPATIONS.length} combinations`, () => {
    let n = 0;
    for (const sea of SEA)
      for (const readiness of READINESS)
        for (const [age, ageNum] of AGES)
          for (const [occupation, noIncome] of OCCUPATIONS) {
            const { grade, reasons } = gradeLead({ southeastAsian: sea, readiness, age, occupation });
            const want = expected(sea.trim().toLowerCase(), readiness, ageNum, noIncome);
            if (grade !== want) throw new Error(`${JSON.stringify({ sea, readiness, age, occupation })} -> ${grade}, want ${want}`);
            expect(isGrade(grade)).toBe(true);
            if (grade < 4 && readiness !== "just-curious") expect(reasons.length).toBeGreaterThan(0);
            if (grade === 4) expect(reasons).toEqual([]);
            n++;
          }
    expect(n).toBe(SEA.length * READINESS.length * AGES.length * OCCUPATIONS.length);
  });
});

describe("gradeLead: rubric boundaries", () => {
  const base = { southeastAsian: "yes", readiness: "ready-this-week", occupation: "Nurse" };
  test.each([
    ["24", 2], ["25", 3], ["26", 3], ["27", 4], ["35", 4], ["36", 3], ["45", 3], ["46", 2],
  ])("age %s -> grade %d", (age, grade) => {
    expect(gradeLead({ ...base, age }).grade).toBe(grade);
  });
  test("constants match Kai's split rule", () => {
    expect(TARGET_AGE).toEqual({ min: 25, max: 45 });
    expect(CORE_AGE).toEqual({ min: 27, max: 35 });
    expect(PIXEL_MIN_GRADE).toBe(3);
  });
  test("ready now and ready this week grade the same", () => {
    expect(gradeLead({ ...base, readiness: "ready-now", age: "30" })).toEqual(gradeLead({ ...base, age: "30" }));
  });
  test("just curious is always 1, whatever else", () => {
    expect(gradeLead({ southeastAsian: "yes", readiness: "just-curious", age: "30", occupation: "Nurse" })).toEqual({ grade: 1, reasons: ["Just curious"] });
  });
  test("no income caps a 3 or 4 at 2 and says why", () => {
    const r = gradeLead({ ...base, age: "30", occupation: "Unemployed" });
    expect(r).toEqual({ grade: 2, reasons: ["No current income listed"] });
    expect(gradeLead({ ...base, age: "40", occupation: "Student" }).reasons).toEqual(["Age 40 outside typical 27-35", "No current income listed"]);
    expect(gradeLead({ ...base, age: "40" }).reasons).toEqual(["Age 40 outside typical 27-35"]);
  });
  test("reasons name each failed check", () => {
    expect(gradeLead({ southeastAsian: "no", readiness: "ready-30-days", age: "50" }).reasons).toEqual([
      "Not Southeast Asian", "Ready in 30 days", "Age 50 outside 25-45",
    ]);
    expect(gradeLead({}).reasons).toEqual(["Southeast Asian not answered", "Readiness not answered", "Age missing or unreadable"]);
  });
  test("null, undefined and wrong types never throw and grade 1", () => {
    for (const bad of [{}, { southeastAsian: null, readiness: null, age: null, occupation: null }, { age: {} as unknown as string }, { readiness: 5 as unknown as string }]) {
      expect(gradeLead(bad).grade).toBe(1);
    }
  });
  test("numeric age is accepted", () => {
    expect(gradeLead({ ...base, age: 30 }).grade).toBe(4);
    expect(gradeLead({ ...base, age: Number.NaN }).grade).toBe(2);
    expect(gradeLead({ ...base, age: -1 }).grade).toBe(2);
  });
});

describe("parseAge / isGrade", () => {
  test("parseAge", () => {
    expect(parseAge("28")).toBe(28);
    expect(parseAge(" 28.5 ")).toBe(28.5);
    for (const bad of ["", "abc", "0x1E", "1e1", "-2", "1234", undefined, null, {}]) expect(parseAge(bad)).toBeNull();
    expect(parseAge(Infinity)).toBeNull();
  });
  test("isGrade", () => {
    for (const g of [1, 2, 3, 4]) expect(isGrade(g)).toBe(true);
    for (const g of [0, 5, 2.5, "3", null, undefined, NaN]) expect(isGrade(g)).toBe(false);
  });
});

describe("gradeLead: concurrency", () => {
  test("10,000 interleaved async gradings are deterministic (no shared state)", async () => {
    const inputs = Array.from({ length: 10_000 }, (_, i) => ({
      southeastAsian: SEA[i % SEA.length], readiness: READINESS[i % READINESS.length],
      age: AGES[i % AGES.length][0], occupation: OCCUPATIONS[i % OCCUPATIONS.length][0],
    }));
    const serial = inputs.map((x) => gradeLead(x).grade);
    const parallel = await Promise.all(inputs.map(async (x, i) => {
      await new Promise((r) => setTimeout(r, i % 7));
      return gradeLead(x).grade;
    }));
    expect(parallel).toEqual(serial);
  });
});
