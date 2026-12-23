// Run: node src/schedules.test.mjs
import assert from "node:assert";
import { parseAmount, planChanges } from "./schedules.js";

assert.equal(parseAmount("$1,234.56"), 123456);
assert.equal(parseAmount("$60.00"), 6000);
assert.equal(parseAmount("$60"), 6000);
assert.equal(parseAmount("Statement: $45.00, due 01/12"), 4500);
assert.equal(parseAmount("  "), 0);
assert.equal(parseAmount(undefined), 0);
assert.equal(parseAmount("$0.00"), 0);
for (const bad of ["$45.00 min $25.00", "pay it", "45.00", "$1,23.00", "$5.1", "$5.123"]) assert.equal(parseAmount(bad), undefined, bad);

const range = { num1: 0, num2: 500000 };
const sofi = { id: "s", name: "Pay SoFi Card", amount: range, next_date: "2027-01-07", completed: false };
const task = (description, content = "Pay SoFi Card") => ({ content, description, due: { date: "2027-01-06T22:00:00Z" } });

// Range → amount.
assert.deepEqual(planChanges([task("$1,234.56")], [sofi]).changes,
  [{ id: "s", name: "Pay SoFi Card", from: range, amount: 123456, amountOp: "isapprox" }]);

// Same amount → nothing to do; blank note → 0, once.
const set = { ...sofi, amount: 123456 };
assert.equal(planChanges([task("$1,234.56")], [set]).changes.length, 0);
assert.equal(planChanges([task("")], [set]).changes[0].amount, 0);
assert.equal(planChanges([task("")], [{ ...set, amount: 0 }]).changes.length, 0);

// Task completed early: it's on next month, the payment isn't in yet → keep the
// amount; once Actual moves on to the same month, the blank applies.
const done = { ...task(""), due: { date: "2027-02-06T22:00:00Z" } };
assert.equal(planChanges([done], [set]).changes.length, 0);
assert.equal(planChanges([done], [{ ...set, next_date: "2027-02-08" }]).changes[0].amount, 0);
assert.equal(planChanges([{ ...task("$5.00"), due: null }], [set]).changes.length, 0);

// Unreadable, unmatched, ambiguous or completed → skipped, never changed.
for (const [tasks, scheds] of [
  [[task("??")], [sofi]],
  [[task("$5.00", "Pay Other Card")], [sofi]],
  [[task("$5.00")], [sofi, { ...sofi, id: "s2" }]],
  [[task("$5.00"), task("$6.00")], [sofi]],
  [[task("$5.00")], [{ ...sofi, completed: true }]],
]) {
  const r = planChanges(tasks, scheds);
  assert.equal(r.changes.length, 0);
  assert.equal(r.skipped.length, tasks.length);
}
console.log("schedules: ok");
