// Run: node src/secrets.test.mjs
import assert from "node:assert";
import { loadSecrets, saveSecrets } from "./secrets.js";

const warn = console.warn;
console.warn = () => {};
let mode = "ok", hostCalls = 0;
const enc = (t) => "enc:" + Buffer.from(t).toString("base64");
const area = () => {
  const data = {};
  return {
    data,
    get: async (keys) => Object.fromEntries([keys].flat().filter(k => k in data).map(k => [k, structuredClone(data[k])])),
    set: async (o) => { Object.assign(data, structuredClone(o)); },
    remove: async (keys) => { for (const k of [keys].flat()) delete data[k]; },
  };
};
const storage = { sync: area(), local: area(), session: area() };
globalThis.chrome = {
  storage,
  runtime: { connectNative: () => {
    let onMessage;
    return {
      onMessage: { addListener: (f) => { onMessage = f; } }, onDisconnect: { addListener() {} }, disconnect() {},
      postMessage: ({ command, text, blob }) => {
        hostCalls++;
        const r = mode === "fail" ? { error: "only supported on Windows" }
          : command === "protect" ? { result: enc(text) }
          : { result: mode === "corrupt" ? "junk" : Buffer.from(blob.slice(4), "base64").toString() };
        queueMicrotask(() => onMessage(r));
      },
    };
  } },
};
let chain = Promise.resolve();
Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: { request: (_, fn) => (chain = chain.then(fn, fn)) } } });
const reset = (sync = {}, local = {}) => {
  for (const a of Object.values(storage)) for (const k of Object.keys(a.data)) delete a.data[k];
  Object.assign(storage.sync.data, sync); Object.assign(storage.local.data, local);
  mode = "ok"; hostCalls = 0;
};
const restart = () => { delete storage.session.data.secrets; };
const old = { sureApiKey: "k", actualPassword: "p\"é", actualFilePassword: "" };

// Migration: encrypted, plain copies gone, other settings kept, survives a restart.
reset({ ...old, actualUrl: "u" }, { todoistToken: "t" });
assert.deepEqual(await loadSecrets(), { ...old, todoistToken: "t" });
assert.deepEqual(storage.sync.data, { actualUrl: "u" });
assert.equal(typeof storage.local.data.secrets, "string");
assert.equal("todoistToken" in storage.local.data, false);
restart();
assert.deepEqual(await loadSecrets(), { ...old, todoistToken: "t" });
hostCalls = 0; await loadSecrets(); assert.equal(hostCalls, 0, "cached for the session");

// Saving changes one value; saving the same again does nothing.
await saveSecrets({ sureApiKey: "k2" }); hostCalls = 0;
await saveSecrets({ sureApiKey: "k2" }); assert.equal(hostCalls, 0);
restart(); assert.deepEqual(await loadSecrets(), { ...old, sureApiKey: "k2", todoistToken: "t" });

// Can't encrypt, or it doesn't read back → nothing lost, retried next session.
for (const bad of ["fail", "corrupt"]) {
  reset(old); mode = bad;
  assert.deepEqual(await loadSecrets(), old);
  assert.deepEqual(storage.local.data.secrets, old);
  mode = "ok"; restart();
  assert.deepEqual(await loadSecrets(), old);
  assert.equal(typeof storage.local.data.secrets, "string");
}

// Unreadable blob → a clear error and the blob is kept; typing them in again works.
reset({}, { secrets: enc("{}") }); mode = "fail";
await assert.rejects(loadSecrets(), /enter them again/);
assert.equal(storage.local.data.secrets, enc("{}"));
mode = "ok";
await saveSecrets({ actualPassword: "new" });
assert.equal((await loadSecrets()).actualPassword, "new");

// Opened in two places at once: one migration, same answer.
reset(old);
const [a, b] = await Promise.all([loadSecrets(), loadSecrets()]);
assert.deepEqual(a, old); assert.deepEqual(b, old); assert.equal(hostCalls, 2);
console.warn = warn;
console.log("secrets: ok");
