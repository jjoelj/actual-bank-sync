// Run: node src/banks/sofi.test.mjs
// All ids, amounts and dates below are made up.
import assert from "node:assert";
import { parseSofieActivities, parseSofieBalance } from "./sofi.js";

const it = (id, price, desc, when = "2026-01-10T20:00:00.00-08:00", status = "COMPLETED") =>
  ({ activityId: id, status, eventDateTime: when, ui: { primaryPrice: price, primaryDescription: desc } });

assert.deepEqual(parseSofieActivities([
  it("a", "-50.00 SOFIE", "SoFi Earn sell"),
  it("b", "+100.00 SOFIE", "SoFi Earn buy"),
  it("c", "+1,000.50 SOFIE", "SoFi Earn buy", "2026-01-12T00:10:00-08:00"),
  it("d", "+0.00001000 BTC", "Bitcoin buy"),           // other coin: skipped
  it("e", "+2.00 SOFID", "SoFiUSD Credit"),            // SoFiUSD, not SOFIE: skipped
  it("f", "+5.00 SOFIE", "SoFi Earn buy", undefined, "PENDING"),
]), [
  { date: "2026-01-10", amount: -5000, payee_name: "SoFi Earn sell", imported_id: "sofi-crypto-a" },
  { date: "2026-01-10", amount: 10000, payee_name: "SoFi Earn buy", imported_id: "sofi-crypto-b" },
  { date: "2026-01-12", amount: 100050, payee_name: "SoFi Earn buy", imported_id: "sofi-crypto-c" },
]);
console.log("ok");

// SOFIE pairs with savings like any SoFi transfer: the "From" side is dropped.
import { removeMatchedIncomingTransfers } from "./sofi.js";
const row = (payee_name, amount, date = "2026-01-10") => ({ date, amount, payee_name });
const data = [
  { mappingKey: "sofi-111", account: { id: "111", type: "Savings" }, transactions: [
    row("To SoFi Crypto", -10000),       // buy, savings side: kept
    row("From SoFi Crypto", 5000),       // sell, savings side: dropped
    row("From Someone", 2000),           // unrelated inflow: kept
  ] },
  { mappingKey: "sofi-crypto", account: { id: "SOFIE" }, transactions: [
    row("SoFi Earn buy", 10000),         // dropped (rule on savings "To" creates it)
    row("SoFi Earn sell", -5000),        // kept (rule turns it into the transfer)
    row("SoFi Earn buy", 300),           // no savings "To" to pair with: kept
  ] },
];
const dropped = removeMatchedIncomingTransfers(data);
assert.deepEqual(data[0].transactions.map(t => t.payee_name), ["To SoFi Crypto", "From Someone"]);
assert.deepEqual(data[1].transactions.map(t => [t.payee_name, t.amount]), [["To Savings", -5000], ["SoFi Earn buy", 300]]);
assert.deepEqual(dropped, { "sofi-111": [{ date: "2026-01-10", amount: 5000 }], "sofi-crypto": [{ date: "2026-01-10", amount: 10000 }] });
console.log("pairing ok");

// Credit export answered with a web page: refuse it, don't parse JS as rows.
import { parseSoFiCreditCsv } from "./sofi.js";
assert.throws(() => parseSoFiCreditCsv("<!doctype html>\n!function(){},c,exports:{}};return e[n].call(c.exports,x,y"));
assert.deepEqual(parseSoFiCreditCsv("Transaction Date,Post Date,Description,Category,Type,Amount\n2026-01-11,2026-01-12,Cafe,Dining,Sale,4.50\n2026-01-11,,Bad,X,Sale,abc"),
  [{ date: "2026-01-12", amount: -450, payee_name: "Cafe", category: "Dining", notes: "Sale", imported_id: "sofi-credit-2026-01-12-4.50-Cafe" }]);
console.log("credit csv ok");

// SOFIE buy dated a day before its savings side still pairs; plain banking rows don't.
const d2 = [
  { mappingKey: "sofi-111", account: { id: "111", type: "Savings" }, transactions: [row("To SoFi Crypto", -2500, "2026-01-12"), row("From Someone", 2000, "2026-01-12")] },
  { mappingKey: "sofi-222", account: { id: "222", type: "Checking" }, transactions: [row("To Savings", -2000, "2026-01-11")] },
  { mappingKey: "sofi-crypto", account: { id: "SOFIE" }, transactions: [row("SoFi Earn buy", 2500, "2026-01-11"), row("SoFi Earn interest payment", 100, "2026-01-11")] },
];
removeMatchedIncomingTransfers(d2);
assert.deepEqual(d2[2].transactions.map(t => t.payee_name), ["SoFi Earn interest payment"]);
assert.deepEqual(d2[0].transactions.map(t => t.payee_name), ["To SoFi Crypto", "From Someone"]);
console.log("sofie day-off ok");

// SOFIE balance from /crypto/api/v1/holdings: other coins ignored, absent = 0.
assert.strictEqual(parseSofieBalance({ assetGroups: [
    { holdings: [{ symbol: "SOFIE", quantity: "1234.56" }] },
    { holdings: [{ symbol: "BTC", quantity: "0.5" }] },
] }), 123456);
assert.strictEqual(parseSofieBalance({ assetGroups: [{ holdings: [{ symbol: "BTC", quantity: "1" }] }] }), 0);
assert.throws(() => parseSofieBalance({}));
