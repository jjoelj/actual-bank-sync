// Run: node src/interest.test.mjs
import assert from "node:assert";
import { checkInterest, mergeInterest } from "./utils.js";

const daily = (apy) => 12 * ((1 + apy / 100) ** (1 / 12) - 1) / 365;
// SoFi's rate sheet pairs 4.70% APY with a 4.60169% interest rate.
assert.equal((daily(4.7) * 365 * 100).toFixed(5), "4.60169");

// Two vaults pooled for the tier: $15,000 + $10,000 = $25,000; $20k at 4.70%, the
// rest 3.30%. Each vault's share is rounded on its own; their credits add up.
const vaultA = [
    { date: "2026-02-01", amount: 2500000, imported_payee: "Deposit" },
    { date: "2026-02-10", amount: -1000000, imported_payee: "To Vault" },
    { date: "2026-02-28", amount: 6000, imported_payee: "Interest Earned" },
    { date: "2026-04-02", amount: 9000, imported_payee: "Interest Earned" },  // late posting for March
];
const vaultB = [
    { date: "2026-02-10", amount: 1000000, imported_payee: "From Savings" },
    { date: "2026-02-28", amount: 3300, imported_payee: "Interest Earned" },
];
const txns = [...vaultA, ...vaultB];
const tiered = [{ from: "2026-01-01", apy: 4.7, cap: 2000000, apyAbove: 3.3 }];
const [feb, mar] = checkInterest([[vaultA, vaultB]], tiered);
const febDay = 2000000 * daily(4.7) + 500000 * daily(3.3);
assert.equal(feb.month, "2026-02");
assert.equal(feb.actual, 9300);
// Feb 28's credit doesn't earn until the next day; the month's total rounds once.
assert.equal(feb.expected, Math.round(28 * febDay));

// The same balances in separate groups each get the full 4.70% on their own $20k.
const [apart] = checkInterest([[vaultA], [vaultB]], tiered);
assert.ok(apart.expected > feb.expected, "separate groups don't share the cap");
// Pooling from a date: one cap across both groups, so the same as one group's total
// (rounding aside), with the top tier's extra all landing on the first account.
const [pooled] = checkInterest([[vaultA], [vaultB]], tiered, { poolFrom: "2026-01-01" });
assert.ok(Math.abs(pooled.expected - feb.expected) <= 1, "poolFrom shares one cap");

// Before roundGroupsFrom, Feb 28's credit earns that same day.
const [early] = checkInterest([[vaultA, vaultB]], tiered, { roundGroupsFrom: "2026-03-01" });
assert.equal(early.expected, Math.round(27 * febDay + 2000000 * daily(4.7) + 509300 * daily(3.3)));
assert.equal(feb.days.length, 28);
assert.deepEqual(feb.days[0], { date: "2026-02-01", balance: 2500000, base: 2000000 * daily(4.7), above: 500000 * daily(3.3) });
assert.equal(mar.month, "2026-03");
assert.equal(mar.actual, 9000);

// A month that accrued but paid nothing still shows; fractions under ½¢ round away.
const small = [
    { date: "2026-01-01", amount: 1000, imported_payee: "Deposit" },
    { date: "2026-02-28", amount: 1, imported_payee: "Interest Earned" },
];
assert.deepEqual(checkInterest([[small]], [{ from: "2026-01-01", apy: 0.5 }]).map(r => [r.month, r.actual, r.expected]),
    [["2026-02", 1, 0]]);
const big = [{ ...small[0], amount: 200000 }, small[1]];
assert.deepEqual(checkInterest([[big]], [{ from: "2026-01-01", apy: 0.5 }]).map(r => [r.month, r.actual, r.expected]),
    [["2026-01", 0, Math.round(31 * 200000 * daily(0.5))], ["2026-02", 1, Math.round(27 * 200000 * daily(0.5) + 200001 * daily(0.5))]], "January's missing payment shows");

// A boost's interest rate adds to the base one: 3.60% APY + 0.70% boost is the
// 4.24% rate on a SoFi statement (3.54193% + 0.69777%).
assert.equal(((daily(3.6) + daily(0.7)) * 365 * 100).toFixed(5), "4.23970");
const boosted = checkInterest([[big]], [{ from: "2026-01-01", apy: 3.3, boost: 0.7 }])[0];
assert.equal(boosted.expected, Math.round(31 * 200000 * (daily(3.3) + daily(0.7))));

assert.equal(checkInterest([[txns]], [{ from: "2026-02-10", apy: 4 }])[0].expected, null, "month before first rate");
assert.equal(checkInterest([[txns.slice(1)]], tiered)[0].expected, null, "history starts mid-month");
assert.deepEqual(checkInterest([[txns.slice(0, 1)]], tiered), []);

// Accounts on their own schedules add up by month and day; one unknown month stays unknown.
const sofie = [{ date: "2026-02-01", amount: 100000, imported_payee: "Buy" }, { date: "2026-02-28", amount: 300, imported_payee: "SoFi Earn interest payment" }];
const sofieFeb = checkInterest([[sofie]], [{ from: "2026-01-01", apy: 4.4 }])[0];
const [both] = mergeInterest([[feb], [sofieFeb]]);
assert.deepEqual([both.actual, both.expected], [feb.actual + sofieFeb.actual, feb.expected + sofieFeb.expected]);
assert.equal(both.days[0].balance, 2600000);
assert.equal(both.days.length, 28);
assert.equal(mergeInterest([[feb], [{ ...sofieFeb, expected: null }]])[0].expected, null);
console.log("checkInterest: OK");
