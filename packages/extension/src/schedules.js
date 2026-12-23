// Copies each card's statement amount from its Todoist task note ("Pay SoFi Card",
// label "Credit Cards") to the Actual schedule with the same name. Amounts only.
import { sendToHost } from "./host.js";

const TASKS_URL = "https://api.todoist.com/api/v1/tasks?label=Credit%20Cards&limit=200";

// Cents; undefined when the note isn't exactly one amount. Blank means no new
// statement yet: 0, because Actual forecasts a range as its midpoint.
export function parseAmount(note) {
  const text = (note ?? "").trim();
  if (!text) return 0;
  const found = text.match(/\$\s?\d[\d,]*(?:\.\d+)?/g) ?? [];
  if (found.length !== 1) return undefined;
  const m = found[0].replace(/[$\s]/g, "").match(/^(\d{1,3}(?:,\d{3})+|\d+),?(?:\.(\d{2}))?$/);
  return m ? Number(m[1].replaceAll(",", "")) * 100 + Number(m[2] ?? 0) : undefined;
}

// Completing a task early moves it to next month (and clears its note) while this
// month's payment is still pending in Actual, so only same-cycle pairs count.
// 7 days covers tasks set a day or two early plus weekend shifts.
const sameCycle = (due, next) => Math.abs(Date.parse(due?.slice(0, 10)) - Date.parse(next)) <= 7 * 86400000;

export function planChanges(tasks, schedules) {
  const changes = [], skipped = [];
  for (const { content: name, description, due } of tasks) {
    const matches = schedules.filter(s => !s.completed && s.name === name);
    const amount = parseAmount(description);
    if (matches.length !== 1 || tasks.filter(t => t.content === name).length !== 1) {
      skipped.push({ name, reason: "no single matching schedule" });
    } else if (!sameCycle(due?.date, matches[0].next_date)) {
      skipped.push({ name, reason: `task and schedule are for different months (${due?.date?.slice(0, 10) ?? "no date"} vs ${matches[0].next_date})` });
    } else if (amount === undefined) {
      skipped.push({ name, reason: "couldn't read one amount in the note" });
    } else if (matches[0].amount !== amount) {
      // isapprox: a refund after the statement makes the autopay a bit smaller.
      changes.push({ id: matches[0].id, name, from: matches[0].amount, amount, amountOp: "isapprox" });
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
  const { todoistToken } = await chrome.storage.local.get("todoistToken");
  if (!todoistToken) throw new Error("No Todoist token saved");
  const tasks = await fetchCardTasks(todoistToken);
  const plan = planChanges(tasks, await sendToHost("getSchedules", { settings }));
  if (apply && plan.changes.length) await sendToHost("setScheduleAmounts", { settings, changes: plan.changes });
  return { ...plan, taskCount: tasks.length };
}
