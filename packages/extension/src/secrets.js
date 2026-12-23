// App passwords and tokens, encrypted by the host with Windows DPAPI and kept on
// this PC only. No PIN: every sync needs them. Decrypted values are cached in
// chrome.storage.session (memory, trusted pages only) until the browser closes.
import { sendToHost } from "./host.js";

const SECRET_KEYS = ["sureApiKey", "actualPassword", "actualFilePassword", "todoistToken"];
// Before this module, they sat in plain text here.
const LEGACY = { sync: ["sureApiKey", "actualPassword", "actualFilePassword"], local: ["todoistToken"] };

const withLock = (fn) => navigator.locks.request("secrets", fn);

// local.secrets is an encrypted string, or a plain object where the host can't
// encrypt (not Windows, or not installed); a plain one is retried on later loads.
async function store(values) {
  let secrets = values;
  try {
    const text = JSON.stringify(values);
    const blob = await sendToHost("protect", { text });
    if (await sendToHost("unprotect", { blob }) !== text) throw new Error("the encrypted copy didn't read back correctly");
    secrets = blob;
  } catch (err) {
    console.warn("Saved tokens and passwords are not encrypted:", err.message);
  }
  await chrome.storage.local.set({ secrets });
  await chrome.storage.session.set({ secrets: values });
  // The new copy is saved either way, so the old plain ones can go.
  await chrome.storage.sync.remove(LEGACY.sync);
  await chrome.storage.local.remove(LEGACY.local);
}

async function load() {
  const cached = (await chrome.storage.session.get("secrets")).secrets;
  if (cached) return cached;

  const { secrets } = await chrome.storage.local.get("secrets");
  const legacy = { ...await chrome.storage.sync.get(LEGACY.sync), ...await chrome.storage.local.get(LEGACY.local) };
  let values = secrets ?? {};
  if (typeof secrets === "string") {
    try {
      values = JSON.parse(await sendToHost("unprotect", { blob: secrets }));
    } catch (err) {
      throw new Error(`Couldn't unlock the saved passwords (${err.message}). If this keeps happening, enter them again in Settings.`);
    }
  }
  const merged = { ...legacy, ...values };
  const plain = typeof secrets === "object" || Object.keys(legacy).length > 0;
  if (plain) await store(merged);
  else await chrome.storage.session.set({ secrets: merged });
  return merged;
}

export const loadSecrets = () => withLock(load);

export function saveSecrets(changes) {
  const unknown = Object.keys(changes).filter(k => !SECRET_KEYS.includes(k));
  if (unknown.length) throw new Error(`Not a secret: ${unknown}`);
  return withLock(async () => {
    // Unreadable (e.g. a different Windows account): start over with what's typed in.
    const current = await load().catch(() => ({}));
    if (Object.entries(changes).every(([k, v]) => current[k] === v)) return;
    await store({ ...current, ...changes });
  });
}
