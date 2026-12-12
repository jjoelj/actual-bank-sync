export const POLL_INTERVAL_MS = 500;
export const POLL_TIMEOUT_MS = 2 * 60 * 1000;

export function subtractOneDay(isoDate) {
    const [y, m, d] = isoDate.split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10);
}

import { createCsvImport, getTransactions, getLatestTransactionDate, getCategories, setTransactionCategory } from './sure.js';
import { sendToHost } from './host.js';
import { getBankForKey } from './accounts.js';

// ── App targets ──────────────────────────────────────────────────────────────
// A mapping value is { sure?: id, actual?: id } — each bank account can sync to
// Sure, Actual, or both. Legacy values (a bare Actual account id string) are
// normalized here and migrated in storage by migrateAccountMappings().

export const APPS = ["sure", "actual"];

export function appTargets(mapping) {
    if (!mapping) return {};
    if (typeof mapping === "string") return { actual: mapping };
    return mapping;
}

// Strip mappings to `app` accounts that no longer exist (the app's accounts were
// reset or recreated), along with their per-app watermark so a remap re-seeds
// from the new account. Mutates the objects passed in; returns the dropped keys.
// Legacy string watermarks are left alone — they still apply to the app that
// stays mapped.
export function pruneDeadMappings(accountMappings, lastTxDates, app, liveIds) {
    // An empty list is more often a half-broken connection than a budget with no
    // accounts, and there'd be nothing to remap to either way — don't wipe on it.
    if (!liveIds.size) return [];
    const dropped = [];
    for (const [key, mapping] of Object.entries(accountMappings)) {
        const { [app]: id, ...others } = appTargets(mapping);
        if (!id || liveIds.has(id)) continue;
        if (Object.keys(others).length) accountMappings[key] = others;
        else delete accountMappings[key];
        if (lastTxDates[key] && typeof lastTxDates[key] === "object") delete lastTxDates[key][app];
        dropped.push(key);
    }
    return dropped;
}

export async function migrateAccountMappings() {
    const { accountMappings = {} } = await chrome.storage.local.get("accountMappings");
    let changed = false;
    for (const [key, value] of Object.entries(accountMappings)) {
        if (typeof value === "string") {
            accountMappings[key] = { actual: value };
            changed = true;
        }
    }
    if (changed) await chrome.storage.local.set({ accountMappings });
}

// Held-back transactions (unmapped categories) are in the bank's balance but
// not yet in either app, so balance math must count them as "already accounted
// for" — otherwise the starting balance / drift absorbs them and goes wrong by
// their sum once they flush.
async function heldBackSum(mappingKey) {
    if (!mappingKey) return 0;
    const { pendingCategoryTxns = {} } = await chrome.storage.local.get("pendingCategoryTxns");
    return (pendingCategoryTxns[mappingKey] || []).reduce((s, tx) => s + (Number(tx.amount) || 0), 0);
}

// Logs, per configured app, the opening balance the app would need for its
// balance to line up with the bank: appBalances = { sure?, actual? } (cents,
// liability-negative), byApp = importTransactions result per app. extraSum is
// money the bank balance includes that arrives in the app some other way —
// e.g. SoFi incoming transfers dropped in favor of the rule-created side.
// extraSum may be a flat cents number (the same for every app) or a per-app map
// { sure, actual } — the per-app form matters when a transfer is already in one
// app from a previous sync, so its amount must only be added for the app that
// still needs it (otherwise the present app double-counts and drifts each sync).
function extraForApp(extraSum, app) {
    if (extraSum && typeof extraSum === "object") return extraSum[app] || 0;
    return extraSum || 0;
}

export async function logBalanceDrift(label, mappingKey, appBalances, byApp, bankBalance, extraSum = 0) {
    const pendingSum = await heldBackSum(mappingKey);
    for (const app of APPS) {
        const appBalance = appBalances?.[app];
        if (appBalance == null) continue;
        const addedSum = byApp?.[app]?.addedSum ?? 0;
        const extra = extraForApp(extraSum, app);
        const expected = appBalance + addedSum + pendingSum + extra;
        const opening = bankBalance - expected;
        console.log(`${label} [${app}]: app ${appBalance} + added ${addedSum}${pendingSum ? ` + held ${pendingSum}` : ""}${extra ? ` + transfers ${extra}` : ""} = ${expected}, bank ${bankBalance}, opening balance needed: ${opening} ($${(opening / 100).toFixed(2)})`);
    }
}

// Sure only ever logs drift, but an Actual account needs an opening anchor: on
// an account's first sync, import a synthetic "Starting Balance" transaction
// dated the day before the sync window so Actual's balance matches the bank.
// Idempotent via imported_id. addedSumOverride lets banks whose balance covers
// only a subset of imported transactions (e.g. Venmo wallet) supply their own
// sum instead of the import result's.
export async function applyActualStartingBalance(label, settings, mapping, { mappingKey, bankBalance, appBalances, byApp, isFirstSync, startDate, importedId, addedSumOverride, extraSum = 0 }) {
    const target = appTargets(mapping);
    if (!target.actual || !isFirstSync || bankBalance == null || !startDate) return;
    const actualBalance = appBalances?.actual;
    if (actualBalance == null) {
        console.warn(`${label}: no Actual balance available, skipping starting balance.`);
        return;
    }
    const addedSum = addedSumOverride ?? byApp?.actual?.addedSum ?? 0;
    const pendingSum = await heldBackSum(mappingKey);
    const startingBalance = bankBalance - (actualBalance + addedSum + pendingSum + extraForApp(extraSum, "actual"));
    if (startingBalance === 0) return;
    const dayBefore = subtractOneDay(startDate);
    await importToActual(`${label} Starting Balance`, settings, target.actual, [{
        date: dayBefore,
        amount: startingBalance,
        payee_name: "Starting Balance",
        category: "Starting Balances",
        imported_id: importedId,
    }]);
    console.log(`${label}: imported Actual starting balance ${startingBalance} on ${dayBefore}`);
}

// Must produce the same key as txFingerprint for the same transaction: the
// dedup and category-application paths key Sure's existing rows with this and
// look them up with txFingerprint. Lowercase the name and use the same
// "Unknown" default — bank descriptions are often uppercase (e.g. WF), so
// without this the keys never match and categories silently fail to apply.
function sureToFingerprint(tx) {
    return `${tx.date}|${tx.signed_amount_cents}|${(tx.name || "Unknown").toLowerCase()}`;
}

function txFingerprint(tx) {
    return `${tx.date}|${tx.amount}|${(tx.payee_name || "Unknown").toLowerCase()}`;
}

// Category held-back queue fingerprint (includes raw category so two rows that
// differ only by category aren't collapsed).
function pendingFingerprint(tx) {
    return `${tx.date}|${tx.amount}|${(tx.payee_name || "Unknown").toLowerCase()}|${tx.category || ""}`;
}

// Split fetched transactions into ones we can import now and ones we hold back
// because their bank category hasn't been mapped to a budget category yet.
// Mapped categories are rewritten to the budget category name (or blank when
// mapped to ""), and uncategorized rows always import. Held-back rows are
// queued under their mapping key until flushPendingCategories() picks them up.
async function applyCategoryMappings(transactions, mappingKey) {
    const bank = getBankForKey(mappingKey);
    if (!bank) return { importable: transactions, heldBack: 0 };

    const { categoryMappings = {}, pendingCategoryTxns = {} } =
        await chrome.storage.local.get(["categoryMappings", "pendingCategoryTxns"]);
    const bankMap = categoryMappings[bank] || {};

    const importable = [];
    const newlyHeld = [];
    for (const tx of transactions) {
        const raw = tx.category;
        if (!raw) {
            importable.push(tx);
        } else if (Object.prototype.hasOwnProperty.call(bankMap, raw)) {
            importable.push({ ...tx, category: bankMap[raw] || undefined });
        } else {
            newlyHeld.push(tx);
        }
    }

    if (newlyHeld.length) {
        const queue = pendingCategoryTxns[mappingKey] || [];
        // Count what's already queued by fingerprint so a re-fetched transaction
        // isn't queued twice — matched 1:1 against the existing queue. Genuinely
        // identical same-day rows (two transactions sharing a fingerprint) are
        // both kept rather than collapsed, which a Set would do.
        const queuedCounts = new Map();
        for (const tx of queue) {
            const fp = pendingFingerprint(tx);
            queuedCounts.set(fp, (queuedCounts.get(fp) || 0) + 1);
        }
        for (const tx of newlyHeld) {
            const fp = pendingFingerprint(tx);
            const already = queuedCounts.get(fp) || 0;
            if (already > 0) {
                queuedCounts.set(fp, already - 1); // re-fetch of one already queued
            } else {
                queue.push({ ...tx });
            }
        }
        pendingCategoryTxns[mappingKey] = queue;
        await chrome.storage.local.set({ pendingCategoryTxns });
    }

    return { importable, heldBack: newlyHeld.length };
}

// A transfer half Sure created itself isn't a bank row, so it mustn't dedup a
// real row with the same date and amount.
// ponytail: a From row whose pairing failed would now duplicate its rule half; rare, visible.
export const isSureCounterpart = (tx) =>
    (Boolean(tx.transfer) || tx.classification === "transfer") && /^(Transfer|Payment) (from|to) /.test(tx.name || "");

// ── Sure import path ─────────────────────────────────────────────────────────
// Sure's CSV import has no imported_id concept: dedup against what's in Sure by
// fingerprint, CSV-import the rest, then set categories per transaction.

async function importToSure(label, accountId, transactions, onProgress) {
    if (transactions.length === 0) return { added: 0, addedSum: 0 };

    let minDate = transactions[0].date, maxDate = transactions[0].date;
    for (const tx of transactions) {
        if (tx.date < minDate) minDate = tx.date;
        if (tx.date > maxDate) maxDate = tx.date;
    }

    const existing = await getTransactions(accountId, { startDate: minDate, endDate: maxDate });
    console.log(`${label}: ${existing.length} existing transactions in Sure (${minDate} → ${maxDate})`);
    // Dedup on date + amount only, NOT the name. Sure has no imported_id, and it
    // auto-enriches merchant names after import (e.g. "WALMART.COM*123" ->
    // "Walmart"), so a name-based key stops matching on the next sync and the row
    // re-imports as a duplicate. Amount and date are immutable, and the multiset
    // count below still keeps genuinely-distinct same-day/same-amount rows.
    const knownCounts = new Map();
    for (const tx of existing) {
        if (isSureCounterpart(tx)) continue;
        const fp = `${tx.date}|${tx.signed_amount_cents}`;
        knownCounts.set(fp, (knownCounts.get(fp) || 0) + 1);
    }
    const newTxs = [];
    for (const tx of transactions) {
        const fp = `${tx.date}|${tx.amount}`;
        const remaining = knownCounts.get(fp) || 0;
        if (remaining > 0) {
            knownCounts.set(fp, remaining - 1);
        } else {
            newTxs.push(tx);
        }
    }

    if (newTxs.length === 0) {
        console.log(`${label}: all ${transactions.length} transactions already in Sure, skipping.`);
        return { added: 0, addedSum: 0 };
    }

    onProgress?.(0, `Uploading ${newTxs.length} to Sure`);
    await createCsvImport(accountId, newTxs);
    await new Promise(r => setTimeout(r, 5000));
    // Categorizing is the slow part (one PATCH per transaction): give it the
    // back half of the upload phase so its per-transaction progress is visible.
    await applyCategories(label, accountId, newTxs, minDate, maxDate, onProgress && ((f, m) => onProgress(0.5 + f * 0.5, m)));
    const addedSum = newTxs.reduce((sum, tx) => sum + tx.amount, 0);
    const skipped = transactions.length - newTxs.length;
    console.log(`${label}: ${transactions.length} total, ${newTxs.length} new via CSV import, ${skipped} already in Sure`);
    return { added: newTxs.length, addedSum };
}

// The CSV import API silently drops the category column, so categories are set
// per transaction afterward via PATCH. Matches each just-imported categorized
// row to its Sure transaction by fingerprint and assigns the resolved category
// only when that transaction is still uncategorized — so categories are set on
// first import and re-syncs never overwrite changes made on the Sure end.
async function applyCategories(label, accountId, importedTxs, minDate, maxDate, onProgress) {
    const categorized = importedTxs.filter(t => t.category);
    if (categorized.length === 0) return;

    let idByName;
    try {
        const cats = await getCategories();
        idByName = new Map(cats.map(c => [c.name, c.id]));
    } catch (err) {
        console.warn(`${label}: could not load categories, skipping category assignment:`, err.message);
        return;
    }

    const current = await getTransactions(accountId, { startDate: minDate, endDate: maxDate });
    const byFp = new Map();
    for (const tx of current) {
        const fp = sureToFingerprint(tx);
        if (!byFp.has(fp)) byFp.set(fp, []);
        byFp.get(fp).push(tx);
    }

    let applied = 0;
    for (let i = 0; i < categorized.length; i++) {
        const tx = categorized[i];
        onProgress?.(i / categorized.length, `Categorizing ${i + 1}/${categorized.length}`);
        const categoryId = idByName.get(tx.category);
        if (!categoryId) {
            console.warn(`${label}: no Sure category named "${tx.category}", leaving uncategorized.`);
            continue;
        }
        const candidates = byFp.get(txFingerprint(tx)) || [];
        // Only assign to a still-uncategorized transaction; never overwrite a
        // category already set in Sure (rules, manual edits, an earlier import).
        const idx = candidates.findIndex(c => !c.category);
        if (idx < 0) continue;
        const match = candidates.splice(idx, 1)[0];
        try {
            await setTransactionCategory(match.id, categoryId);
            applied++;
        } catch (err) {
            console.warn(`${label}: failed to set category on ${match.id}:`, err.message);
        }
    }
    if (applied) console.log(`${label}: set category on ${applied} transaction(s).`);
}

// ── Actual import path ───────────────────────────────────────────────────────
// Actual dedups natively by imported_id; the worker resolves category names to
// Actual category ids and reports the summed amount of what was actually added.

async function importToActual(label, settings, accountId, transactions, onProgress) {
    if (transactions.length === 0) return { added: 0, addedSum: 0 };

    let minDate = transactions[0].date, maxDate = transactions[0].date;
    for (const tx of transactions) {
        if (tx.date < minDate) minDate = tx.date;
        if (tx.date > maxDate) maxDate = tx.date;
    }

    const existing = await sendToHost("getTransactions", { settings, accountId, startDate: minDate, endDate: maxDate });
    console.log(`${label}: ${existing.length} existing transactions in Actual (${minDate} → ${maxDate})`);
    // Date + amount only, as in importToSure: banks rename merchants after the
    // fact (Barclays: "Sq *Yummy Future" -> "Yummy Future"), so a name in the
    // key re-imports the row as a duplicate.
    // Match by imported_id first; the fingerprint only covers the rest.
    const knownIds = new Set(existing.map(tx => tx.imported_id).filter(Boolean));
    const byId = transactions.filter(tx => tx.imported_id && knownIds.has(tx.imported_id));
    const claimed = new Set(byId.map(tx => tx.imported_id));
    const knownCounts = new Map();
    for (const tx of existing) {
        if (claimed.has(tx.imported_id)) continue;
        if (tx.transfer_id && !tx.imported_id) continue; // rule-created other half, not a bank row
        const fp = `${tx.date}|${tx.amount}`;
        knownCounts.set(fp, (knownCounts.get(fp) || 0) + 1);
    }
    const newTxs = [];
    for (const tx of transactions) {
        if (claimed.has(tx.imported_id)) continue;
        const fp = `${tx.date}|${tx.amount}`;
        const remaining = knownCounts.get(fp) || 0;
        if (remaining > 0) {
            knownCounts.set(fp, remaining - 1);
        } else {
            newTxs.push(tx);
        }
    }

    if (newTxs.length === 0) {
        console.log(`${label}: all ${transactions.length} transactions already in Actual, skipping.`);
        return { added: 0, addedSum: 0 };
    }

    const idCounts = new Map();
    const deduped = newTxs.map(tx => {
        if (!tx.imported_id) return tx;
        const n = (idCounts.get(tx.imported_id) || 0) + 1;
        idCounts.set(tx.imported_id, n);
        return n > 1 ? { ...tx, imported_id: `${tx.imported_id}-${n}` } : tx;
    });

    const collisions = [...idCounts.values()].filter(n => n > 1).length;
    if (collisions) console.warn(`${label}: ${collisions} imported_id collision(s) resolved`);

    onProgress?.(0, `Uploading ${deduped.length} to Actual`);
    const result = await sendToHost("importTransactions", { settings, accountId, transactions: deduped });
    const added = result?.added?.length ?? 0;
    const updated = result?.updated?.length ?? 0;
    const fpMatched = transactions.length - newTxs.length;
    console.log(`${label}: sent ${deduped.length} to Actual, added ${added}, updated ${updated}, skipped ${deduped.length - added - updated}, fingerprint-matched ${fpMatched}`);
    // ponytail: lists everything sent, not just the skipped ones (Actual doesn't say which it skipped).
    if (deduped.length - added - updated > 0) console.log(`${label}: sent rows: ${deduped.map(t => `${t.date} ${t.amount} ${t.payee_name} [${t.imported_id}]`).join(" | ")}`);
    return { added, addedSum: result?.addedSum ?? 0 };
}

// Import transactions whose categories are already finalized (budget category
// names or blank) into every app the mapping targets.
async function importResolved(label, settings, target, transactions, onProgress) {
    // One app failing must not block the other: byApp only gets entries for
    // apps that imported successfully, failures are reported alongside so the
    // caller can keep the account retryable (don't mark it synced).
    const byApp = {};
    const failures = [];
    if (transactions.length > 0) {
        const apps = [target.sure && "sure", target.actual && "actual"].filter(Boolean);
        for (let i = 0; i < apps.length; i++) {
            const app = apps[i];
            const base = i / apps.length, span = 1 / apps.length;
            const sub = onProgress && ((f, m) => onProgress(base + f * span, m));
            try {
                byApp[app] = app === "sure"
                    ? await importToSure(`${label} [sure]`, target.sure, transactions, sub)
                    : await importToActual(`${label} [actual]`, settings, target.actual, transactions, sub);
            } catch (err) {
                console.error(`${label}: ${app} import failed:`, err.message);
                failures.push(`${app}: ${err.message}`);
            }
        }
    }
    const added = Math.max(0, ...Object.values(byApp).map(r => r.added));
    return { added, byApp, failures };
}

export async function importTransactions(label, settings, mapping, transactions, mappingKey, onProgress) {
    const target = appTargets(mapping);
    if (!target.sure && !target.actual) return { added: 0, byApp: {}, failures: [] };
    if (transactions.length === 0) return { added: 0, byApp: {}, failures: [] };

    const { importable, heldBack } = await applyCategoryMappings(transactions, mappingKey);
    if (heldBack > 0) {
        console.log(`${label}: holding back ${heldBack} transaction(s) with unmapped categories.`);
    }
    return importResolved(label, settings, target, importable, onProgress);
}

// Import queued transactions whose bank category has since been mapped. Runs
// without a bank tab — it only translates categories and posts to the apps.
// Returns the number of transactions imported. onProgress(key, fraction,
// message) reports per-account upload progress; a null message signals done.
// chrome.storage saves NaN as null, so check null before Number().
const hasAmount = (tx) => tx.amount != null && Number.isFinite(Number(tx.amount));

export async function flushPendingCategories(settings, targetKeys, onProgress) {
    const { categoryMappings = {}, pendingCategoryTxns = {}, accountMappings = {} } =
        await chrome.storage.local.get(["categoryMappings", "pendingCategoryTxns", "accountMappings"]);

    const keys = targetKeys?.length ? targetKeys : Object.keys(pendingCategoryTxns);
    let totalAdded = 0;
    let changed = false;

    for (const key of keys) {
        let queue = pendingCategoryTxns[key];
        if (!queue?.length) continue;
        // Amount-less rows can never import.
        if (queue.some(tx => !hasAmount(tx))) {
            queue = pendingCategoryTxns[key] = queue.filter(hasAmount);
            changed = true;
        }
        const target = appTargets(accountMappings[key]);
        if (!target.sure && !target.actual) continue;
        const bankMap = categoryMappings[getBankForKey(key)] || {};

        const ready = [];
        const remaining = [];
        for (const tx of queue) {
            if (Object.prototype.hasOwnProperty.call(bankMap, tx.category)) {
                ready.push({ ...tx, category: bankMap[tx.category] || undefined });
            } else {
                remaining.push(tx);
            }
        }

        if (ready.length) {
            console.log(`Flush ${key}: importing ${ready.length} previously held transaction(s).`);
            onProgress?.(key, 0, `Importing ${ready.length} mapped`);
            let res;
            try {
                res = await importResolved(`Flush ${key}`, settings, target, ready, onProgress && ((f, m) => onProgress(key, f, m)));
                totalAdded += res.added;
            } finally {
                onProgress?.(key, null, null); // clear the row's progress when done
            }
            // Only drain the queue when every app took the import — a partial
            // failure keeps the rows queued so the failed app gets them later
            // (the successful app dedups the re-send).
            if (res.failures.length) {
                console.warn(`Flush ${key}: keeping ${ready.length} transaction(s) queued, import failed:`, res.failures.join("; "));
            } else {
                pendingCategoryTxns[key] = remaining;
                changed = true;
            }
        }
    }

    if (changed) await chrome.storage.local.set({ pendingCategoryTxns });
    return { added: totalAdded };
}

export function getDateChunks(startDate, endDate, maxDays) {
    const chunks = [];
    let current = new Date(startDate);
    const end = new Date(endDate);

    while (current < end) {
        const chunkEnd = new Date(current);
        chunkEnd.setDate(chunkEnd.getDate() + maxDays);
        if (chunkEnd > end) chunkEnd.setTime(end.getTime());
        chunks.push([isoDate(current), isoDate(chunkEnd)]);
        current = new Date(chunkEnd);
        current.setDate(current.getDate() + 1);
    }

    return chunks;
}

export function parseCsvLine(line) {
    const result = [];
    let current = "";
    let inQuotes = false;

    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') {
            inQuotes = !inQuotes;
        } else if (ch === "," && !inQuotes) {
            result.push(current);
            current = "";
        } else {
            current += ch;
        }
    }
    result.push(current);
    return result;
}

// ── Date helpers ─────────────────────────────────────────────────────────────

export function isoDate(date) {
    return date.toISOString().split("T")[0];
}

export function pacificDate(date) {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(date);
}

export function toLocalDate(timestamp) {
    if (timestamp == null) return null;
    if (typeof timestamp === "number") {
        const d = new Date(timestamp);
        return Number.isNaN(d.getTime()) ? null : pacificDate(d);
    }
    const str = String(timestamp);
    if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str;
    const parsed = new Date(str);
    if (Number.isNaN(parsed.getTime())) return null;
    return pacificDate(parsed);
}

// The calendar quarter containing isoStr — reward caps (US Bank Cash+'s $2,000
// of 5% purchases) reset on quarter boundaries.
export function quarterRange(isoStr) {
    const [y, m] = isoStr.split("-").map(Number);
    const q = Math.floor((m - 1) / 3);
    const pad = (n) => String(n).padStart(2, "0");
    return {
        startDate: `${y}-${pad(q * 3 + 1)}-01`,
        // Day 0 of the month after the quarter's last month = that month's last day.
        endDate: `${y}-${pad(q * 3 + 3)}-${new Date(Date.UTC(y, q * 3 + 3, 0)).getUTCDate()}`,
        label: `Q${q + 1} ${y}`,
    };
}

export function offsetDate(isoStr, days) {
    const [y, m, d] = isoStr.split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

// Watermarks are per app: lastTxDates[key] = { sure?, actual? } where a date is
// that app's latest known transaction, null means the app has no transactions
// yet (needs full history), and a missing field means unknown (seed it).
// Legacy entries are a bare date string — the shared watermark from before
// per-app tracking — and apply to every app mapped at migration time.
function normalizeTxEntry(value, target) {
    if (value == null) return {};
    if (typeof value === "string") {
        const entry = {};
        for (const app of APPS) if (target[app]) entry[app] = value;
        return entry;
    }
    return { ...value };
}

// Re-read each mapped app's latest transaction date (null when it has none).
// The app is the source of truth and is asked on every sync, not just the first:
// a stored watermark only ever moves forward, so deleting transactions in Actual
// or Sure would otherwise leave the window starting after the hole and the gap
// would never refill. A failed query keeps whatever was stored.
export async function refreshLastTxDates(settings, lastTxDates, accountMappings, keys) {
    const { backfillFrom = {} } = await chrome.storage.local.get("backfillFrom");
    let consumed = false;

    for (const key of keys) {
        const target = appTargets(accountMappings[key]);
        const entry = normalizeTxEntry(lastTxDates[key], target);
        if (target.sure) {
            try {
                entry.sure = (await getLatestTransactionDate(target.sure)) ?? null;
            } catch (err) {
                console.warn(`Failed to read latest Sure transaction for ${key}:`, err.message);
            }
        }
        if (target.actual) {
            try {
                entry.actual = (await sendToHost("getLatestTransactionDate", { settings, accountId: target.actual })) ?? null;
            } catch (err) {
                console.warn(`Failed to read latest Actual transaction for ${key}:`, err.message);
            }
        }
        // A one-shot backfill (from the reward tracker) drags the window back past
        // what the apps already hold: re-fetched transactions still carry the raw
        // bank category the tracker needs, and the apps dedupe the re-import by
        // imported_id. A null entry already means full history, so leave it.
        const from = backfillFrom[key];
        if (from) {
            for (const app of APPS) if (target[app] && entry[app] && from < entry[app]) entry[app] = from;
            delete backfillFrom[key];
            consumed = true;
        }

        lastTxDates[key] = entry;
    }
    await chrome.storage.local.set({ lastTxDates, ...(consumed ? { backfillFrom } : {}) });
}

// The sync window starts at the earliest date any mapped app needs: its own
// watermark, full history (syncFromDate) when the app has no transactions yet,
// or the legacy fallbacks when its watermark is unknown.
export function getSyncPlan(lastSyncDates, syncFromDate, key, lastTxDates = {}, mapping) {
    const endDate = pacificDate(new Date());
    const target = appTargets(mapping);
    const apps = APPS.filter(a => target[a]);
    const entry = normalizeTxEntry(lastTxDates[key], target);

    let startDate;
    if (apps.length) {
        const dates = apps.map(app =>
            entry[app] === null ? syncFromDate : (entry[app] ?? (lastSyncDates[key] || syncFromDate)));
        startDate = dates.some(d => !d) ? null : dates.reduce((a, b) => (a < b ? a : b));
    } else {
        const entryDates = Object.values(entry).filter(Boolean);
        startDate = (entryDates.length ? entryDates.reduce((a, b) => (a < b ? a : b)) : null)
            || lastSyncDates[key] || syncFromDate;
    }
    if (!startDate) return null;

    return { startDate, endDate };
}

export function reportProgress(options, ...args) {
    if (typeof options.onProgress === "function") {
        options.onProgress(...args);
    }
}

// ── Tab helpers ──────────────────────────────────────────────────────────────

// Opens in its own minimized window so syncs stay out of sight; bringing it up
// for a manual login takes windows.update({ state: "normal", focused: true }).
// Created at desktop size, then minimized: a window created minimized has no
// size, so pages lay out narrow (WF drops its sign-in box) and restoring it
// brings back a sliver. Can flash on screen for a moment.
// ponytail: hidden pages get timer throttling; if a bank stalls minimized, give
// that bank a normal window again.
export async function openTabBackground(url) {
    const win = await chrome.windows.create({ url, type: "normal", width: 1280, height: 800, focused: false });
    await chrome.windows.update(win.id, { state: "minimized" });
    return win.tabs[0];
}

export function onTabClose(tabId, onClose) {
    function listener(removedTabId) {
        if (removedTabId === tabId) {
            chrome.tabs.onRemoved.removeListener(listener);
            onClose();
        }
    }
    chrome.tabs.onRemoved.addListener(listener);
    return () => chrome.tabs.onRemoved.removeListener(listener);
}


export async function updateLastSyncDate(key, date) {
    const { lastSyncDates = {} } = await chrome.storage.local.get("lastSyncDates");
    lastSyncDates[key] = date;
    await chrome.storage.local.set({ lastSyncDates });
}

export async function updateLastSyncMetrics(key, transactions, byApp) {
    const { lastSyncMetrics = {}, activeSyncSessionId = null, activeSyncSummary = null, lastTxDates = {}, accountMappings = {} } = await chrome.storage.local.get([
        "lastSyncMetrics",
        "activeSyncSessionId",
        "activeSyncSummary",
        "lastTxDates",
        "accountMappings",
    ]);

    const metrics = {
        count: transactions.length,
        inflow: 0,
        outflow: 0,
        net: 0,
        sessionId: activeSyncSessionId,
    };

    for (const tx of transactions) {
        const amount = Number(tx.amount) || 0;
        metrics.net += amount;
        if (amount > 0) metrics.inflow += amount;
        if (amount < 0) metrics.outflow += Math.abs(amount);
    }

    const nextSummary = activeSyncSessionId
        ? updateSyncSummary(activeSyncSummary, activeSyncSessionId, key, metrics)
        : activeSyncSummary;

    const updates = { ...(nextSummary ? { activeSyncSummary: nextSummary } : {}) };
    if (transactions.length > 0) {
        lastSyncMetrics[key] = metrics;
        updates.lastSyncMetrics = lastSyncMetrics;

        let maxDate = transactions[0].date;
        for (const tx of transactions) {
            if (tx.date > maxDate) maxDate = tx.date;
        }
        // Advance the watermark only for apps whose import succeeded (byApp has
        // an entry per successful app); without byApp, assume all mapped apps.
        const target = appTargets(accountMappings[key]);
        const entry = normalizeTxEntry(lastTxDates[key], target);
        const succeeded = byApp ? Object.keys(byApp) : null;
        for (const app of APPS) {
            if (target[app] && (succeeded == null || succeeded.includes(app))) entry[app] = maxDate;
        }
        lastTxDates[key] = entry;
        updates.lastTxDates = lastTxDates;
    } else if (!lastSyncMetrics[key]) {
        lastSyncMetrics[key] = metrics;
        updates.lastSyncMetrics = lastSyncMetrics;
    }
    if (Object.keys(updates).length > 0) await chrome.storage.local.set(updates);
}

export async function updateLastSyncStats(key, transactions, byApp) {
    await updateLastSyncMetrics(key, transactions, byApp);
    await recordBankCategories(key, transactions);
}

// How much category history the reward tracker keeps. Measured in quarters, not
// days, and snapped to a quarter boundary: caps reset on those boundaries, so a
// cutoff landing mid-quarter would leave the oldest retained quarter partial and
// its total quietly wrong. Also where a backfill re-sync starts.
export const SPEND_RETENTION_QUARTERS = 4;

// The quarters the tracker holds data for, newest first. Walking back one day
// from a quarter's start lands in the previous quarter, whatever its length.
export function retainedQuarters(isoStr) {
    const quarters = [];
    let cursor = isoStr;
    for (let i = 0; i < SPEND_RETENTION_QUARTERS; i++) {
        const quarter = quarterRange(cursor);
        quarters.push(quarter);
        cursor = offsetDate(quarter.startDate, -1);
    }
    return quarters;
}

export function spendRetentionStart(isoStr) {
    const [y, m] = isoStr.split("-").map(Number);
    const q = Math.floor((m - 1) / 3) - (SPEND_RETENTION_QUARTERS - 1);
    const year = y + Math.floor(q / 4);
    const quarter = ((q % 4) + 4) % 4; // JS % keeps the sign; quarters must not
    return `${year}-${String(quarter * 3 + 1).padStart(2, "0")}-01`;
}

// Keep the bank's own category on every synced transaction. This is the
// categorization card reward caps are actually assessed on (US Bank Cash+ pays
// 5% on two of *its* categories, capped at $2,000/quarter) — once imported, only
// the mapped app category survives, and that can't be reversed back into it.
// Stored per transaction rather than pre-summed so overlapping sync windows
// dedupe by id instead of double-counting.
export async function recordBankCategories(key, transactions) {
    const categorized = transactions.filter((tx) => tx.category && tx.date);
    if (!categorized.length) return;

    const { bankCategorySpend = {} } = await chrome.storage.local.get("bankCategorySpend");
    const entries = { ...(bankCategorySpend[key] || {}) };
    for (const tx of categorized) {
        // imported_id is the bank's stable id; without one, the same fingerprint
        // the apps dedupe on. Either way a re-sync overwrites rather than adds.
        const id = tx.imported_id || `${tx.date}|${tx.amount}|${tx.payee_name || ""}`;
        // Payee too: the bank's category can be broader than its own reward
        // categories, and the merchant is the only way to tell what's inside one.
        entries[id] = [tx.date, tx.category, Number(tx.amount) || 0, tx.payee_name || ""];
    }

    const cutoff = spendRetentionStart(pacificDate(new Date()));
    for (const [id, [date]] of Object.entries(entries)) if (date < cutoff) delete entries[id];

    bankCategorySpend[key] = entries;
    await chrome.storage.local.set({ bankCategorySpend });
}

function updateSyncSummary(summary, sessionId, key, metrics) {
    const byKey = {
        ...((summary?.sessionId === sessionId && summary?.byKey) ? summary.byKey : {}),
        [key]: metrics,
    };
    const values = Object.values(byKey);

    return {
        sessionId,
        byKey,
        syncedAccounts: values.length,
        transactionCount: values.reduce((sum, item) => sum + (item.count || 0), 0),
        inflow: values.reduce((sum, item) => sum + (item.inflow || 0), 0),
        outflow: values.reduce((sum, item) => sum + (item.outflow || 0), 0),
    };
}

// Check monthly interest credits against an APY schedule.
// groups: [[transactions, ...], ...] — one transaction list per account; accounts in
// the same group pool their balance for the tier, and the group's interest is split
// by balance. From poolFrom on, every account pools for one tier instead: each earns
// apyAbove on its own balance and the top tier's extra goes to the first account.
// SoFi did both: until 2026-08-03 the main savings account tiered alone and its
// vaults together; from then on, one $20k across all, with the "incremental
// interest" credited to main savings (per the Aug 2026 statement notice).
// rates: [{ from: "YYYY-MM-DD", apy: 4.7, cap?: cents, apyAbove?: 3.3, boost?: 0.7 }],
// each in effect from its date until the next; with a cap, only the balance up to
// it earns apy and the rest earns apyAbove. A boost is an APY too, but SoFi adds
// its interest rate to the base interest rate rather than adding the APYs: 3.60%
// APY (3.54193%) + 0.70% boost (0.69777%) = 4.23970%, the "4.24%" a SoFi statement
// shows.
// ponytail: the boost applies to both tiers; SoFi's boosts so far had no tiers.
// Interest accrues daily on the end-of-day balance; each group's month is rounded to
// the cent once (for SoFi: main savings, and the vaults' combined total), with no
// carry-over, and credited dated the month's last day. Before roundGroupsFrom the
// whole month is rounded once instead and the credit earns on its own day — SoFi's
// statements fit that through Oct 2025 and the group rule from Nov 2025, with no
// notice of the change. Within the vaults SoFi rounds
// the smaller ones and gives the leftover cent to the largest, so a single vault can
// be a cent off its own share while the group total holds. A credit before
// the 20th is taken as a late posting for the prior month. The credit only earns from
// the next day. Months with nothing paid are included, so a missed payment shows up.
// expected is null when that month predates the first rate or the account history.
// days: per-day { date, balance, base, above } — interest (fractional cents) on the
// balance up to the cap at apy, and over it at apyAbove; null base = no rate yet.
// Matches SoFi's rate sheet: daily rate = interest rate / 365, where the interest
// rate is the APY un-compounded monthly (4.70% APY -> 4.60169%). SoFi "may" use
// 1/366 in leap years; we always use 365. Verified per account, to the cent in all
// but a few months, against a year of SoFi statements.
// Add checkInterest results from accounts on different rate schedules, month by
// month and day by day. A month's expected is null if any account's is.
export function mergeInterest(lists) {
    const months = new Map();
    for (const r of lists.flat()) {
        const m = months.get(r.month) ?? { month: r.month, actual: 0, expected: 0, days: new Map() };
        m.actual += r.actual;
        m.expected = m.expected == null || r.expected == null ? null : m.expected + r.expected;
        for (const d of r.days) {
            const x = m.days.get(d.date);
            if (!x) { m.days.set(d.date, { ...d }); continue; }
            x.balance += d.balance;
            x.base = x.base == null || d.base == null ? null : x.base + d.base;
            x.above += d.above;
        }
        months.set(r.month, m);
    }
    return [...months.values()].sort((a, b) => a.month.localeCompare(b.month))
        .map((m) => ({ ...m, days: [...m.days.values()].sort((a, b) => a.date.localeCompare(b.date)) }));
}

export function checkInterest(groups, rates, { poolFrom, roundGroupsFrom } = {}) {
    const isInterest = (tx) => tx.amount > 0 && /interest/i.test(tx.imported_payee || tx.payee_name || tx.notes || "");
    const rateOf = (apy) => 12 * ((1 + apy / 100) ** (1 / 12) - 1);
    const daily = (apy, boost = 0) => (rateOf(apy) + rateOf(boost)) / 365;
    const prevMonth = (month) => offsetDate(`${month}-01`, -1).slice(0, 7);
    const sortedRates = [...rates].sort((a, b) => a.from.localeCompare(b.from));
    const credits = new Map(), dates = [];
    const pools = groups.filter((g) => g.length).map((g) => g.map((transactions) => {
        const net = new Map(), creditedOn = new Map();
        for (const tx of transactions) {
            net.set(tx.date, (net.get(tx.date) ?? 0) + tx.amount);
            dates.push(tx.date);
            if (!isInterest(tx)) continue;
            creditedOn.set(tx.date, (creditedOn.get(tx.date) ?? 0) + tx.amount);
            const month = tx.date.slice(8) >= "20" ? tx.date.slice(0, 7) : prevMonth(tx.date.slice(0, 7));
            credits.set(month, (credits.get(month) ?? 0) + tx.amount);
        }
        return { net, creditedOn, balance: 0, earning: 0, accrued: new Map() };
    }));
    if (!credits.size) return [];
    const last = [...credits.keys()].sort().at(-1);
    const accounts = pools.flat();

    const first = dates.sort()[0];
    const unknown = new Set(), days = new Map();
    for (let date = first; date.slice(0, 7) <= last; date = offsetDate(date, 1)) {
        const month = date.slice(0, 7);
        const rate = sortedRates.findLast((r) => r.from <= date);
        if (!days.has(month)) days.set(month, []);
        // Today's interest credit starts earning tomorrow (from roundGroupsFrom).
        const nextDay = !roundGroupsFrom || date >= roundGroupsFrom;
        for (const a of accounts) {
            a.balance += a.net.get(date) ?? 0;
            a.earning = a.balance - (nextDay ? a.creditedOn.get(date) ?? 0 : 0);
        }
        const balance = accounts.reduce((t, a) => t + a.earning, 0);
        if (!rate) {
            unknown.add(month);
            days.get(month).push({ date, balance, base: null, above: 0 });
            continue;
        }
        let base = 0, above = 0;
        if (poolFrom && date >= poolFrom) {
            const b = accounts.reduce((t, a) => t + Math.max(a.earning, 0), 0);
            const lo = daily(rate.cap == null ? rate.apy : rate.apyAbove, rate.boost);
            base = (rate.cap == null ? b : Math.min(b, rate.cap)) * daily(rate.apy, rate.boost);
            above = rate.cap == null ? 0 : Math.max(b - rate.cap, 0) * lo;
            for (const a of accounts) a.accrued.set(month, (a.accrued.get(month) ?? 0) + Math.max(a.earning, 0) * lo);
            const extra = base + above - b * lo;
            accounts[0].accrued.set(month, accounts[0].accrued.get(month) + extra);
            days.get(month).push({ date, balance, base, above });
            continue;
        }
        for (const pool of pools) {
            const b = pool.reduce((t, a) => t + Math.max(a.earning, 0), 0);
            if (b <= 0) continue;
            const poolBase = (rate.cap == null ? b : Math.min(b, rate.cap)) * daily(rate.apy, rate.boost);
            const poolAbove = rate.cap == null ? 0 : Math.max(b - rate.cap, 0) * daily(rate.apyAbove, rate.boost);
            base += poolBase;
            above += poolAbove;
            for (const a of pool) {
                a.accrued.set(month, (a.accrued.get(month) ?? 0) + (poolBase + poolAbove) * Math.max(a.earning, 0) / b);
            }
        }
        days.get(month).push({ date, balance, base, above });
    }
    return [...days.keys()].map((month) => {
        const known = !unknown.has(month) && first <= `${month}-01`;
        const sum = (list) => list.reduce((t, a) => t + (a.accrued.get(month) ?? 0), 0);
        const expected = !roundGroupsFrom || `${month}-01` >= roundGroupsFrom
            ? pools.reduce((t, pool) => t + Math.round(sum(pool)), 0)
            : Math.round(sum(accounts));
        return { month, actual: credits.get(month) ?? 0, expected: known ? expected : null, days: days.get(month) };
    }).filter((r) => r.actual || r.expected);
}
