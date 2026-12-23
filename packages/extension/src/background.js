import { installLogCapture, clearLogBuffer } from "./logger.js";
installLogCapture();

import { syncSoFi, getSoFiAccountsForPopup } from "./banks/sofi.js";
import { syncVenmo } from "./banks/venmo.js";
import { applyVenmoGroupCategories } from "./banks/venmoGroups.js";
import { syncBilt } from "./banks/bilt.js";
import { syncCapitalOne, getCapitalOneAccountsForPopup } from "./banks/capitalone.js";
import { syncFidelity } from "./banks/fidelity.js";
import { syncTarget } from "./banks/target.js";
import { syncUSBank, getUSBankAccountsForPopup } from "./banks/usbank.js";
import { syncWellsFargo, getWellsFargoAccountsForPopup } from "./banks/wellsfargo.js";
import { syncSamsung } from "./banks/samsung.js";
import * as sure from "./sure.js";
import { sendToHost, saveLogin, isUnlocked } from "./host.js";
import { reconcileAll } from "./reconcile.js";
import { syncSchedules } from "./schedules.js";
import { loadSecrets } from "./secrets.js";
import { ACCOUNT_TYPES } from "./accounts.js";
import { pacificDate, flushPendingCategories, appTargets, migrateAccountMappings, offsetDate } from "./utils.js";

const SINGLE_ACCOUNT_SYNC = {
  bilt:     syncBilt,
  fidelity: syncFidelity,
  target:   syncTarget,
  samsung:  syncSamsung,
};

const ALARM_NAME = "scheduled-sync";
const DEFAULT_SYNC_TIME = "12:00";   // daily; the user can change it (autoSyncTime)
const MIN_ALARM_DELAY_MS = 60 * 1000;
const OFFLINE_RETRY_MS = 30 * 60 * 1000;

// ── App configuration ────────────────────────────────────────────────────────

const SETTINGS_KEYS = ["sureUrl", "actualUrl", "actualSyncId"];

async function getStoredSettings() {
  const { sureApiKey, actualPassword, actualFilePassword } = await loadSecrets();
  return { ...await chrome.storage.sync.get(SETTINGS_KEYS), sureApiKey, actualPassword, actualFilePassword };
}

function sureConfigured(settings) {
  return Boolean(settings.sureApiKey && settings.sureUrl);
}

function actualConfigured(settings) {
  return Boolean(settings.actualUrl && settings.actualPassword && settings.actualSyncId);
}

// Latest progress per account, so a popup opened mid-sync can show it.
const liveProgress = new Map();

function sendProgress(key, percent, message) {
  if (message == null) liveProgress.delete(key);
  else liveProgress.set(key, { percent, message });
  chrome.runtime.sendMessage({ type: "SYNC_PROGRESS", key, percent, message }).catch(() => {});
}

// Per-account progress reporter for flushes (upload phase only). A null message
// clears the row's progress; otherwise the 0→1 fraction maps onto the full bar.
function sendFlushProgress(key, frac, message) {
  if (message == null) sendProgress(key, null);
  else sendProgress(key, Math.round(frac * 100), message);
}

// A fresh worker has no sync running: a reload or crash mid-sync leaves the
// flag behind and the popup stuck on "Sync in progress".
chrome.storage.local.remove(["activeSyncSessionId", "activeSyncSummary"]);

// ── Alarm setup ──────────────────────────────────────────────────────────────

chrome.runtime.onInstalled.addListener(() => {
  migrateAccountMappings().catch((err) => console.error("Mapping migration failed:", err));
  scheduleNextSyncAlarm().catch((err) => console.error("Failed to schedule sync alarm:", err));
  console.log("Bank Sync installed, alarm scheduled.");
});

// A sync missed while the computer or browser was off runs about a minute
// after the browser starts (alarms aren't guaranteed to survive a restart).
chrome.runtime.onStartup.addListener(() => {
  scheduleNextSyncAlarm({ atStartup: true }).catch((err) => console.error("Failed to schedule sync alarm:", err));
});

// No internet → don't open bank windows that can't load; check again later.
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== ALARM_NAME) return;
  if (!(await isOnline())) {
    console.warn("Auto sync: no internet; checking again in 30 minutes.");
    await setSyncAlarm(Date.now() + OFFLINE_RETRY_MS);
    return;
  }
  runSync().catch((err) => console.error("Sync failed:", err));
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (syncInProgress) return;
  const relevant = areaName === "local"
    ? changes.accountMappings || changes.lastSyncDates || changes.syncFromDate
    : areaName === "sync" && changes.autoSyncTime;
  if (!relevant) return;
  scheduleNextSyncAlarm().catch((err) => console.error("Failed to reschedule sync alarm:", err));
});

// ── Sync orchestration ───────────────────────────────────────────────────────

let syncInProgress = false;
let flushQueued = false;
// Guards against overlapping reconcile runs (e.g. the popup reopened mid-run),
// which would spawn concurrent Actual workers against the shared dataDir.
let reconcileInProgress = false;

// Coalescing flush driver. Requests that arrive while a sync or an earlier flush
// is running don't get dropped — they set flushQueued, and the in-flight run
// loops to pick them up (or runSync drains on completion). This way mapping a
// category while a previous flush is still running still imports.
function requestFlush() {
  flushQueued = true;
  pumpFlush();
}

async function pumpFlush() {
  if (syncInProgress) return;       // a sync or flush is running; it will drain on completion
  if (!flushQueued) return;
  syncInProgress = true;
  try {
    while (flushQueued) {
      flushQueued = false;
      try {
        const settings = await getStoredSettings();
        const { added } = await flushPendingCategories(settings, undefined, sendFlushProgress);
        if (added) console.log(`Flushed ${added} mapped transaction(s).`);
      } catch (err) {
        console.warn("Flush failed:", err.message);
      }
    }
  } finally {
    syncInProgress = false;
  }
  await notifyPopup();
}

// Fetch current balances from each configured app, keyed by mapping key:
// appBalances[key] = { sure: cents|null, actual: cents|null }.
async function fetchAppBalances(settings, accountMappings) {
  let sureBalanceById = {};
  let actualBalanceById = {};
  if (sureConfigured(settings)) {
    try {
      const accounts = await sure.getAccounts();
      sureBalanceById = Object.fromEntries(accounts.map(a => [a.id, a.balance_cents]));
    } catch (err) {
      console.warn("Failed to fetch Sure balances:", err.message);
    }
  }
  if (actualConfigured(settings)) {
    try {
      const accounts = await sendToHost("getAccounts", { settings });
      actualBalanceById = Object.fromEntries(accounts.map(a => [a.id, a.balance_cents]));
    } catch (err) {
      console.warn("Failed to fetch Actual balances:", err.message);
    }
  }

  const appBalances = {};
  for (const [key, mapping] of Object.entries(accountMappings)) {
    const target = appTargets(mapping);
    appBalances[key] = {
      sure:   target.sure   != null ? (sureBalanceById[target.sure]     ?? null) : null,
      actual: target.actual != null ? (actualBalanceById[target.actual] ?? null) : null,
    };
  }
  return appBalances;
}

// Runs at the end of every sync, even when every bank was already synced today.
async function tidyActual(settings, options) {
  if (!actualConfigured(settings)) return;
  try {
    const cleared = await sendToHost("clearTransferHalves", { settings });
    if (cleared) console.log(`Marked ${cleared} transfer half(s) as cleared.`);
  } catch (err) {
    console.warn("Clearing transfer halves failed:", err.message);
  }
  await updateCardSchedules(settings, options);
}

// Statement amounts from Todoist. After the banks, so card balances are current;
// never fails the sync.
async function updateCardSchedules(settings, options) {
  const { scheduleSyncOn } = await chrome.storage.local.get("scheduleSyncOn");
  if (!scheduleSyncOn || options.targetKeys?.length) return;
  try {
    const { changes, skipped } = await syncSchedules(settings, { apply: true });
    for (const c of changes) console.log(`Schedule "${c.name}": ${c.skip ? `nothing due, skipped ${c.skip}` : "amount updated"}`);
    for (const s of skipped) console.warn(`Schedule "${s.name}": ${s.reason}`);
  } catch (err) {
    console.warn("Updating card schedules failed:", err.message);
  }
}

async function runSync(options = {}) {
  if (syncInProgress) {
    console.log("Sync already in progress, skipping.");
    return;
  }
  syncInProgress = true;
  const syncSessionId = Date.now();
  try {
  await migrateAccountMappings();
  await chrome.storage.local.set({
    activeSyncSessionId: syncSessionId,
    activeSyncSummary: {
      sessionId: syncSessionId,
      byKey: {},
      syncedAccounts: 0,
      transactionCount: 0,
      inflow: 0,
      outflow: 0,
    },
  });
  console.log("Starting sync...");

  const settings = await getStoredSettings();

  if (!sureConfigured(settings) && !actualConfigured(settings)) {
    console.warn("Sync skipped: neither Sure nor Actual is configured.");
    return;
  }

  const { accountMappings = {} } = await chrome.storage.local.get("accountMappings");

  if (Object.keys(accountMappings).length === 0) {
    console.warn("Sync skipped: No account mappings configured.");
    return;
  }

  // Saved logins are locked until the PIN is entered once this browser session.
  // Skipped or timed out → banks fall back to manual sign-in.
  const { savedLogins = {} } = await chrome.storage.local.get("savedLogins");
  if (Object.keys(savedLogins).length && !(await ensureUnlocked())) console.warn("PIN not entered; saved logins stay locked this sync.");

  const appBalances = await fetchAppBalances(settings, accountMappings);

  const { lastSyncDates = {} } = await chrome.storage.local.get("lastSyncDates");
  const today = pacificDate(new Date());

  let scopedMappings;
  if (options.targetKeys?.length) {
    scopedMappings = Object.fromEntries(Object.entries(accountMappings).filter(([key]) => options.targetKeys.includes(key)));
  } else {
    scopedMappings = Object.fromEntries(Object.entries(accountMappings).filter(([key]) => lastSyncDates[key] !== today));
  }

  const keys = Object.keys(scopedMappings);

  // Safety net: import any held-back transactions whose category has since been
  // mapped (the popup also flushes immediately when a mapping is saved).
  try {
    const { added } = await flushPendingCategories(settings, keys, sendFlushProgress);
    if (added) console.log(`Flushed ${added} previously held transaction(s).`);
  } catch (err) {
    console.warn("Failed to flush pending categories:", err.message);
  }

  if (keys.length === 0) {
    console.log("All accounts already synced today.");
    await tidyActual(settings, options);
    return;
  }

  const sofiKeys = keys.filter(k => k.startsWith("sofi-"));
  if (sofiKeys.length) {
    sofiKeys.forEach(k => sendProgress(k, 5, "Opening SoFi"));
    const allSofiMappings = Object.fromEntries(Object.entries(accountMappings).filter(([k]) => k.startsWith("sofi-")));
    await syncSoFi(settings, allSofiMappings, {
      ...getSyncOptionsForKeys(options, sofiKeys, (key, percent, message) => sendProgress(key, percent, message)),
      syncKeys: sofiKeys, appBalances,
    });
    // Banking accounts sync as a group, so rows you didn't click got progress too.
    Object.keys(allSofiMappings).forEach(k => sendProgress(k, null));
  }

  const caponeKeys = keys.filter(k => k.startsWith("capitalone-"));
  if (caponeKeys.length) {
    caponeKeys.forEach(k => sendProgress(k, 5, "Opening Capital One"));
    const allCaponeMappings = Object.fromEntries(Object.entries(accountMappings).filter(([k]) => k.startsWith("capitalone-")));
    await syncCapitalOne(settings, allCaponeMappings, {
      ...getSyncOptionsForKeys(options, caponeKeys, (key, percent, message) => sendProgress(key, percent, message)),
      syncKeys: caponeKeys, appBalances,
    });
    caponeKeys.forEach(k => sendProgress(k, null));
  }

  const usbankKeys = keys.filter(k => k.startsWith("usbank-"));
  if (usbankKeys.length) {
    usbankKeys.forEach(k => sendProgress(k, 5, "Opening US Bank"));
    const allUSBankMappings = Object.fromEntries(Object.entries(accountMappings).filter(([k]) => k.startsWith("usbank-")));
    await syncUSBank(settings, allUSBankMappings, {
      ...getSyncOptionsForKeys(options, usbankKeys, (key, percent, message) => sendProgress(key, percent, message)),
      syncKeys: usbankKeys, appBalances,
    });
    usbankKeys.forEach(k => sendProgress(k, null));
  }

  const wfKeys = keys.filter(k => k.startsWith("wf-"));
  for (const key of wfKeys) {
    sendProgress(key, 5, "Opening Wells Fargo");
    await syncWellsFargo(settings, scopedMappings, key, { ...getSyncOptionsForKeys(options, [key], (percent, message) => sendProgress(key, percent, message)), appBalances });
    sendProgress(key, null);
  }

  const venmoKeys = keys.filter(k => ACCOUNT_TYPES[k]?.bank === "venmo");
  if (venmoKeys.length) {
    venmoKeys.forEach(k => sendProgress(k, 5, "Opening Venmo"));
    await syncVenmo(settings, scopedMappings, { ...getSyncOptionsForKeys(options, venmoKeys, (key, percent, message) => sendProgress(key, percent, message)), appBalances });
    venmoKeys.forEach(k => sendProgress(k, null));
  }

  for (const key of keys) {
    const syncFn = SINGLE_ACCOUNT_SYNC[ACCOUNT_TYPES[key]?.bank];
    if (syncFn) {
      sendProgress(key, 5, "Opening bank");
      await syncFn(settings, scopedMappings, key, { ...getSyncOptionsForKeys(options, [key], (percent, message) => sendProgress(key, percent, message)), appBalances });
      sendProgress(key, null);
    }
  }

  await tidyActual(settings, options);

  const { lastSyncMetrics = {}, lastSyncDates: currentSyncDates = {} } = await chrome.storage.local.get(["lastSyncMetrics", "lastSyncDates"]);
  const mappedKeys = Object.keys(accountMappings);
  const syncedAccounts = mappedKeys.filter(k => currentSyncDates[k]).length;
  const metricValues = mappedKeys.map(k => lastSyncMetrics[k]).filter(Boolean);
  const newSummary = syncedAccounts > 0
    ? metricValues.reduce((acc, m) => ({
        ...acc,
        transactionCount: acc.transactionCount + (m.count || 0),
        inflow: acc.inflow + (m.inflow || 0),
        outflow: acc.outflow + (m.outflow || 0),
      }), { syncedAccounts, transactionCount: 0, inflow: 0, outflow: 0 })
    : undefined;
  await chrome.storage.local.set({
    lastSyncTime: Date.now(),
    lastCompletedSyncSessionId: syncSessionId,
    ...(newSummary !== undefined ? { lastCompletedSyncSummary: newSummary } : {}),
  });
  console.log("Sync complete.");

  await notifyPopup();

  } finally {
    await chrome.storage.local.remove(["activeSyncSessionId", "activeSyncSummary"]);
    liveProgress.clear();
    syncInProgress = false;
    await scheduleNextSyncAlarm();
    // Drain anything mapped while this sync was running (or queued meanwhile).
    requestFlush();
  }
}

// ── Categories (merged across apps) ──────────────────────────────────────────
// Category mappings store budget category names, resolved per app at import
// time, so the popup works against the union of both apps' categories.

async function getMergedCategories() {
  const settings = await getStoredSettings();
  const byName = new Map();
  // `apps` records which apps have the category, so the popup can flag names
  // that exist in only one of them.
  const add = (c, app) => {
    const existing = byName.get(c.name);
    if (existing) {
      if (!existing.apps.includes(app)) existing.apps.push(app);
      existing.parent = existing.parent ?? c.parent ?? null;
    } else {
      byName.set(c.name, { ...c, apps: [app] });
    }
  };
  if (sureConfigured(settings)) {
    try {
      for (const c of await sure.getCategories()) add(c, "sure");
    } catch (err) {
      console.warn("Failed to load Sure categories:", err.message);
    }
  }
  if (actualConfigured(settings)) {
    try {
      for (const c of await sendToHost("getCategories", { settings })) add(c, "actual");
    } catch (err) {
      console.warn("Failed to load Actual categories:", err.message);
    }
  }
  return [...byName.values()];
}

// Create the category in every configured app so the name resolves on both
// sides at import time.
async function createMergedCategory(name) {
  const settings = await getStoredSettings();
  let created = null;
  const apps = [];
  const errors = [];
  if (sureConfigured(settings)) {
    try {
      created = await sure.createCategory(name);
      apps.push("sure");
    } catch (err) {
      errors.push(`Sure: ${err.message}`);
    }
  }
  if (actualConfigured(settings)) {
    try {
      const c = await sendToHost("createCategory", { settings, name });
      created = created ?? c;
      apps.push("actual");
    } catch (err) {
      errors.push(`Actual: ${err.message}`);
    }
  }
  if (!created) throw new Error(errors.join("; ") || "No app configured");
  if (errors.length) console.warn("Category created partially:", errors.join("; "));
  return { ...created, apps };
}

// ── Per-app transaction maintenance (popup Reset / per-row delete) ───────────

async function getTransactionCount(app, accountId) {
  if (app === "sure") return sure.getTransactionCount(accountId);
  const settings = await getStoredSettings();
  return sendToHost("getTransactionCount", { settings, accountId });
}

async function deleteAllTransactions(app, accountId) {
  if (app === "sure") return sure.deleteAllTransactions(accountId);
  const settings = await getStoredSettings();
  return sendToHost("deleteAllTransactions", { settings, accountId });
}

// ── Reconcile actions ────────────────────────────────────────────────────────

// Resolve a category accepted from the other app onto one app's transaction.
// categoryName may be null to clear the category (the other side was blank).
async function acceptReconcileCategory(targetApp, transactionId, categoryName) {
  const settings = await getStoredSettings();
  if (targetApp === "actual") {
    await sendToHost("updateTransactionCategory", { settings, transactionId, categoryName: categoryName || null });
    return;
  }
  let categoryId = null;
  if (categoryName) {
    const cats = await sure.getCategories();
    const found = cats.find((c) => c.name === categoryName) || (await sure.createCategory(categoryName));
    categoryId = found.id;
  }
  await sure.setTransactionCategory(transactionId, categoryId);
}

// Delete one app's transactions on or after fromDate and roll its watermark back
// to the day before, so a targeted resync re-pulls the window (and the missing
// transaction with it). The other app's rows dedup on re-import.
async function resetAccountFrom(key, app, fromDate) {
  const settings = await getStoredSettings();
  const { accountMappings = {} } = await chrome.storage.local.get("accountMappings");
  const accountId = appTargets(accountMappings[key])[app];
  if (!accountId) throw new Error(`No ${app} account mapped for ${key}.`);

  const deleted = app === "sure"
    ? await sure.deleteAllTransactions(accountId, { startDate: fromDate })
    : await sendToHost("deleteTransactionsFrom", { settings, accountId, startDate: fromDate });

  const { lastTxDates = {} } = await chrome.storage.local.get("lastTxDates");
  const prev = lastTxDates[key];
  const entry = prev && typeof prev === "object" ? { ...prev } : {};
  entry[app] = offsetDate(fromDate, -1);
  lastTxDates[key] = entry;
  await chrome.storage.local.set({ lastTxDates });

  console.log(`Reconcile: reset ${app} for ${key} from ${fromDate} (deleted ${deleted}), watermark → ${entry[app]}.`);
  return { deleted };
}

// ── PIN prompt ───────────────────────────────────────────────────────────────
// Opens pin.html and resolves true once it unlocks, false if the window is
// closed. No timeout: the sync waits for the PIN however long it takes.
// Polls rather than waits on events: the API calls keep the service worker
// alive meanwhile. Concurrent callers share one window.
let pinPrompt = null;

function ensureUnlocked() {
  pinPrompt ??= (async () => {
    if (await isUnlocked()) return true;
    // Centered over the browser window (a service worker can't see the screen).
    const width = 360, height = 340;
    const at = await chrome.windows.getLastFocused().catch(() => null);
    const pos = at?.width ? { left: Math.round(at.left + (at.width - width) / 2), top: Math.round(at.top + (at.height - height) / 2) } : {};
    const win = await chrome.windows.create({ url: "pin.html", type: "popup", width, height, focused: true, ...pos });
    for (;;) {
      await new Promise((r) => setTimeout(r, 1000));
      if (await isUnlocked()) return true;
      if (!(await chrome.windows.get(win.id).catch(() => null))) return false;
    }
  })().catch(() => false).finally(() => { pinPrompt = null; });
  return pinPrompt;
}

// ── Message handler (from popup) ─────────────────────────────────────────────

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // From a bank content script when the user logs in by hand.
  if (msg.type === "SAVE_LOGIN" && sender.tab) {
    ensureUnlocked()
      .then((ok) => { if (!ok) throw new Error("PIN not entered"); })
      .then(() => saveLogin(msg.bank, { username: msg.username, password: msg.password }))
      .then(() => { console.log(`Saved login for ${msg.bank}`); sendResponse({ ok: true }); })
      .catch((err) => { console.error(`Saving ${msg.bank} login failed:`, err.message); sendResponse({ error: err.message }); });
    return true;
  }

  if (msg.type === "UNLOCK_PIN") {
    ensureUnlocked().then((ok) => sendResponse({ ok }));
    return true;
  }

  if (msg.type === "TEST_SURE_CONNECTION") {
    sure.testConnection()
        .then(() => sendResponse({ ok: true }))
        .catch((err) => sendResponse({ error: err.message }));
    return true;
  }

  if (msg.type === "TEST_ACTUAL_CONNECTION") {
    sendToHost("testConnection", { settings: msg.settings })
        .then(() => sendResponse({ ok: true }))
        .catch((err) => sendResponse({ error: err.message }));
    return true;
  }

  if (msg.type === "GET_SURE_ACCOUNTS") {
    sure.getAccounts()
      .then((accounts) => sendResponse({ accounts }))
      .catch((err) => sendResponse({ error: err.message }));
    return true;
  }

  if (msg.type === "GET_ACTUAL_ACCOUNTS") {
    getStoredSettings()
      .then((settings) => sendToHost("getAccounts", { settings }))
      .then((accounts) => sendResponse({ accounts }))
      .catch((err) => sendResponse({ error: err.message }));
    return true;
  }

  if (msg.type === "GET_ACTUAL_TRANSACTIONS") {
    getStoredSettings()
      .then((settings) => sendToHost("getTransactions", { settings, accountId: msg.accountId, startDate: msg.startDate || "1970-01-01", endDate: "9999-12-31" }))
      .then((transactions) => sendResponse({ transactions }))
      .catch((err) => sendResponse({ error: err.message }));
    return true;
  }

  if (msg.type === "SYNC_SCHEDULES") {
    getStoredSettings()
      .then((settings) => syncSchedules(settings, { apply: msg.apply === true }))
      .then((result) => sendResponse(result))
      .catch((err) => sendResponse({ error: err.message }));
    return true;
  }

  if (msg.type === "GET_SYNC_PROGRESS") {
    sendResponse({ progress: Object.fromEntries(liveProgress) });
    return true;
  }

  if (msg.type === "RUN_SYNC") {
    if (syncInProgress) {
      sendResponse({ error: "Sync already in progress" });
      return true;
    }
    runSync(msg.options || {})
        .then(() => sendResponse({ ok: true }))
        .catch((err) => sendResponse({ error: err.message }));
    return true;
  }

  if (msg.type === "GET_CATEGORIES") {
    getMergedCategories()
      .then((categories) => sendResponse({ categories }))
      .catch((err) => sendResponse({ error: err.message }));
    return true;
  }

  if (msg.type === "CREATE_CATEGORY") {
    createMergedCategory(msg.name)
      .then((category) => sendResponse({ category }))
      .catch((err) => sendResponse({ error: err.message }));
    return true;
  }

  if (msg.type === "FLUSH_PENDING_CATEGORIES") {
    requestFlush();
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === "APPLY_VENMO_GROUP_CATEGORIES") {
    getStoredSettings()
      .then((settings) => applyVenmoGroupCategories(settings))
      .then((result) => sendResponse({ result }))
      .catch((err) => sendResponse({ error: err.message }));
    return true;
  }

  if (msg.type === "GET_SOFI_ACCOUNTS") {
    getSoFiAccountsForPopup()
      .then((accounts) => sendResponse({ accounts }))
      .catch((err) => sendResponse({ error: err.message }));
    return true;
  }

  if (msg.type === "GET_CAPITALONE_ACCOUNTS") {
    getCapitalOneAccountsForPopup()
      .then((accounts) => sendResponse({ accounts }))
      .catch((err) => sendResponse({ error: err.message }));
    return true;
  }

  if (msg.type === "GET_USBANK_ACCOUNTS") {
    getUSBankAccountsForPopup()
      .then((accounts) => sendResponse({ accounts }))
      .catch((err) => sendResponse({ error: err.message }));
    return true;
  }

  if (msg.type === "GET_TRANSACTION_COUNT") {
    getTransactionCount(msg.app, msg.accountId)
      .then((count) => sendResponse({ count }))
      .catch((err) => sendResponse({ error: err.message }));
    return true;
  }

  if (msg.type === "DELETE_ALL_TRANSACTIONS") {
    if (syncInProgress) {
      sendResponse({ error: "Sync in progress, try again later" });
      return true;
    }
    syncInProgress = true;
    deleteAllTransactions(msg.app, msg.accountId)
      .then((count) => sendResponse({ count }))
      .catch((err) => sendResponse({ error: err.message }))
      .finally(() => { syncInProgress = false; });
    return true;
  }

  if (msg.type === "GET_WF_ACCOUNTS") {
    getWellsFargoAccountsForPopup()
      .then((accounts) => sendResponse({ accounts }))
      .catch((err) => sendResponse({ error: err.message }));
    return true;
  }

  if (msg.type === "RECONCILE") {
    if (reconcileInProgress) {
      sendResponse({ error: "Reconcile already in progress" });
      return true;
    }
    reconcileInProgress = true;
    (async () => {
      const settings = await getStoredSettings();
      if (!sureConfigured(settings) || !actualConfigured(settings)) {
        throw new Error("Reconcile needs both Sure and Actual configured.");
      }
      const { accountMappings = {} } = await chrome.storage.local.get("accountMappings");
      const { syncFromDate } = await chrome.storage.local.get("syncFromDate");
      // Stream each account to the popup as it finishes so the view fills in
      // incrementally; the final return still carries the full report.
      const onAccount = (account) =>
        chrome.runtime.sendMessage({ type: "RECONCILE_ACCOUNT", account }).catch(() => {});
      return reconcileAll(settings, accountMappings, { startDate: syncFromDate }, onAccount);
    })()
      .then((report) => sendResponse({ report }))
      .catch((err) => sendResponse({ error: err.message }))
      .finally(() => { reconcileInProgress = false; });
    return true;
  }

  if (msg.type === "RECONCILE_ACCEPT") {
    acceptReconcileCategory(msg.targetApp, msg.transactionId, msg.categoryName ?? null)
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ error: err.message }));
    return true;
  }

  if (msg.type === "RECONCILE_RESET_FROM") {
    if (syncInProgress) {
      sendResponse({ error: "Sync in progress, try again later" });
      return true;
    }
    syncInProgress = true;
    resetAccountFrom(msg.key, msg.app, msg.date)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ error: err.message }))
      .finally(() => { syncInProgress = false; });
    return true;
  }

  if (msg.type === "CLEAR_LOGS") {
    clearLogBuffer()
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ error: err.message }));
    return true;
  }
});

async function notifyPopup() {
  const { lastSyncDates = {}, lastSyncTime, nextScheduledSyncAt = null } = await chrome.storage.local.get(["lastSyncDates", "lastSyncTime", "nextScheduledSyncAt"]);
  chrome.runtime.sendMessage({ type: "SYNC_UPDATED", lastSyncDates, lastSyncTime, nextScheduledSyncAt }).catch(() => {});
}

function getSyncOptionsForKeys(options, keys, onProgress) {
  return { onProgress };
}

// Daily at the chosen time, whether or not the last sync worked, so a failing
// bank never retries in a loop. At browser start, an overdue account (missed
// while the computer or browser was off, or its last sync failed) syncs about
// a minute later instead.
async function scheduleNextSyncAlarm({ atStartup = false } = {}) {
  const { accountMappings = {}, lastSyncDates = {}, syncFromDate } = await chrome.storage.local.get([
    "accountMappings",
    "lastSyncDates",
    "syncFromDate",
  ]);

  const mappedKeys = Object.keys(accountMappings);
  if (!mappedKeys.length) {
    await chrome.alarms.clear(ALARM_NAME);
    await chrome.storage.local.set({ nextScheduledSyncAt: null });
    return;
  }

  const lastDates = mappedKeys.map((key) => lastSyncDates[key] || syncFromDate).filter(Boolean);
  if (!lastDates.length) {
    await chrome.alarms.clear(ALARM_NAME);
    await chrome.storage.local.set({ nextScheduledSyncAt: null });
    return;
  }

  const { autoSyncTime = DEFAULT_SYNC_TIME } = await chrome.storage.sync.get("autoSyncTime");
  const [hour, minute] = autoSyncTime.split(":").map(Number);
  // The sync time on the given local date, plus `days`.
  const syncTimeOn = (date, days = 0) => {
    const d = new Date(date);
    d.setDate(d.getDate() + days);
    d.setHours(hour, minute, 0, 0);
    return d.getTime();
  };

  const now = Date.now();
  const overdue = lastDates.some((iso) => syncTimeOn(`${iso}T00:00:00`, 1) <= now);
  const todays = syncTimeOn(now);
  const nextWhen = atStartup && overdue ? now + MIN_ALARM_DELAY_MS
    : todays > now ? todays : syncTimeOn(now, 1);
  await setSyncAlarm(nextWhen);
}

async function setSyncAlarm(when) {
  await chrome.alarms.clear(ALARM_NAME);
  chrome.alarms.create(ALARM_NAME, { when });
  await chrome.storage.local.set({ nextScheduledSyncAt: when });
}

// navigator.onLine only knows about a network adapter, not the internet, so
// make a real (tiny, no-content) request. Any answer at all means online.
const isOnline = () => fetch("https://www.gstatic.com/generate_204", { mode: "no-cors", cache: "no-store", signal: AbortSignal.timeout(10000) })
  .then(() => true, () => false);
