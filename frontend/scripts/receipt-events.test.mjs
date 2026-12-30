import assert from "node:assert/strict";
import test from "node:test";
import { receiptChanged, watchReceipts } from "../src/lib/receipt-events.ts";

function browser(t) {
  const timers = new Map();
  const writes = [];
  let key = 0;
  globalThis.window = Object.assign(new EventTarget(), {
    localStorage: { setItem: (name, value) => writes.push({ name, value }) },
    setTimeout: fn => { timers.set(++key, fn); return key; },
    clearTimeout: id => timers.delete(id),
  });
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  t.after(() => {
    delete globalThis.window;
    delete globalThis.document;
  });
  return { writes, flush() {
    for (const fn of timers.values()) fn();
    timers.clear();
  } };
}

test("Уведомление о поступлении обновляет окно и передаёт в соседние вкладки только сигнал", t => {
  const { writes, flush } = browser(t);
  let updates = 0;
  const stop = watchReceipts(() => updates++);
  const updated = { id: "case-id", full_name: "Тест", paid_total: "10100.25" };
  assert.equal(receiptChanged(updated), updated);
  flush();
  assert.equal(updates, 1);
  assert.equal(writes.length, 1);
  assert.doesNotMatch(writes[0].value, /case-id|Тест|10100\.25/);
  const external = name => window.dispatchEvent(Object.assign(new Event("storage"), { key: name }));
  external("other-key");
  flush();
  assert.equal(updates, 1);
  external(writes[0].name);
  flush();
  assert.equal(updates, 2);
  assert.equal(writes.length, 1);
  external(writes[0].name);
  stop();
  flush();
  assert.equal(updates, 2);
});

test("После возврата на дашборд срабатывает одно обновление, включая возврат из кеша браузера", t => {
  const { flush } = browser(t);
  let updates = 0;
  const stop = watchReceipts(() => updates++);
  window.localStorage.setItem = () => { throw Error("storage disabled"); };
  document.visibilityState = "hidden";
  receiptChanged(undefined);
  flush();
  assert.equal(updates, 0);
  document.visibilityState = "visible";
  document.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new Event("focus"));
  flush();
  assert.equal(updates, 1);
  window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
  flush();
  assert.equal(updates, 2);
  receiptChanged(undefined);
  flush();
  assert.equal(updates, 3);
  stop();
  window.dispatchEvent(new Event("focus"));
  flush();
  assert.equal(updates, 3);
});
