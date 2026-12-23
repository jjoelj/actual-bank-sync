// Copies each card's statement amount from its Todoist task note ("Pay SoFi Card",
// label "Credit Cards") to the Actual schedule with the same name. Amounts only.
import { sendToHost } from "./host.js";
import { loadSecrets } from "./secrets.js";
import { pacificDate } from "./utils.js";

const TASKS_URL = "https://api.todoist.com/api/v1/tasks?label=Credit%20Cards&limit=200";

// Cents; null when blank, undefined when it isn't exactly one amount.
export function parseAmount(note) {
  const text = (note ?? "").trim();
  if (!text) return null;
  const found = text.match(/\$\s?\d[\d,]*(?:\.\d+)?/g) ?? [];
  if (found.length !== 1) return undefined;
  const m = found[0].replace(/[$\s]/g, "").match(/^(\d{1,3}(?:,\d{3})+|\d+),?(?:\.(\d{2}))?$/);
  return m ? Number(m[1].replaceAll(",", "")) * 100 + Number(m[2] ?? 0) : undefined;
}

// Completing a task early moves it to next month (and clears its note) while this
// month's payment is still pending in Actual, so only same-cycle pairs count.
// 7 days covers tasks set a day or two early plus weekend shifts.
const daysBetween = (from, to) => (Date.parse(to?.slice(0, 10)) - Date.parse(from?.slice(0, 10))) / 86400000;
const sameCycle = (due, next) => Math.abs(daysBetween(due, next)) <= 7;
// A day before Actual starts listing it as upcoming (7 days by default); the
// statement is weeks old by then.
const DUE_SOON_DAYS = 8;

// A $0.00 note, or a blank one on a card owing nothing just before the due date,
// means there's no payment: skip that date. Any other blank shows as $0 (Actual
// forecasts a range as its midpoint), so a missing amount is never hidden.
export function planChanges(tasks, schedules, today) {
  const changes = [], skipped = [];
  for (const { content: name, description, due } of tasks) {
    const matches = schedules.filter(s => !s.completed && s.name === name);
    const noted = parseAmount(description);
    if (matches.length !== 1 || tasks.filter(t => t.content === name).length !== 1) {
      skipped.push({ name, reason: "no single matching schedule" });
    } else if (!sameCycle(due?.date, matches[0].next_date)) {
      skipped.push({ name, reason: `task and schedule are for different months (${due?.date?.slice(0, 10) ?? "no date"} vs ${matches[0].next_date})` });
    } else if (noted === undefined) {
      skipped.push({ name, reason: "couldn't read one amount in the note" });
    } else {
      const { id, amount: from, next_date, balance } = matches[0];
      const amount = noted ?? 0;
      const soon = noted === null && daysBetween(today, next_date) <= DUE_SOON_DAYS;
      const skip = noted === 0 || (soon && balance != null && balance >= 0);
      if (soon && !skip) skipped.push({ name, reason: `due ${next_date} and the card has a balance, but the note has no amount` });
      // isapprox: a refund after the statement makes the autopay a bit smaller.
      if (skip || from !== amount) changes.push({ id, name, from, amount, amountOp: "isapprox", ...(skip && { skip: next_date }) });
    }
  }
  return { changes, skipped };
}

async function fetchCardTasks(token) {
  const tasks = [];
  let cursor = null;
  do {
    const res = await fetch(TASKS_URL + (cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""),
      { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(res.status === 401 || res.status === 403 ? "Todoist rejected the token" : `Todoist returned ${res.status}`);
    const page = await res.json();
    tasks.push(...page.results);
    cursor = page.next_cursor;
  } while (cursor);
  return tasks;
}

// Preview unless `apply`.
export async function syncSchedules(settings, { apply = false } = {}) {
  const { todoistToken } = await loadSecrets();
  if (!todoistToken) throw new Error("No Todoist token saved");
  const tasks = await fetchCardTasks(todoistToken);
  const plan = planChanges(tasks, await sendToHost("getSchedules", { settings }), pacificDate(new Date()));
  if (apply && plan.changes.length) await sendToHost("setScheduleAmounts", { settings, changes: plan.changes });
  return { ...plan, taskCount: tasks.length };
}
