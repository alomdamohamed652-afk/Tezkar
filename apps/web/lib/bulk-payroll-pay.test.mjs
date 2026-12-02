import test from "node:test";
import assert from "node:assert/strict";
import { runBulkPay, classifyItems, payloadKey } from "./bulk-payroll-pay.mjs";

const mk = (id, net, paid) => ({ id, employee_name: "emp-" + id, net_amount: net, approval_status: "APPROVED", remaining_amount: Math.max(0, net - paid) });
const opts = { paymentDate: "2026-12-02", paymentMethod: "CASH", settlementSource: "CURRENT_CUSTODY", custodyEmployeeId: "c1", reference: "", notes: "" };

// In-memory fake server: enforces idempotency like the real endpoint.
function fakeServer(items, { failIds = [] } = {}) {
  const byKey = new Map();
  const calls = [];
  const state = items.map((i) => ({ ...i }));
  return {
    state, calls,
    fetchItems: async () => state.map((i) => ({ ...i })),
    payItem: async (id, body) => {
      calls.push({ id, key: body.idempotencyKey });
      if (byKey.has(body.idempotencyKey)) return { replayed: true };
      if (failIds.includes(id)) throw new Error("رصيد العهدة لا يكفي");
      const it = state.find((x) => x.id === id);
      if (body.amount > Number(it.remaining_amount) + 0.0001) throw new Error("PAYROLL_OVERPAYMENT");
      it.remaining_amount = Number(it.remaining_amount) - body.amount;
      byKey.set(body.idempotencyKey, true);
      return { replayed: false };
    },
  };
}

test("classify: settled, zero and negative net are skipped with reasons", () => {
  const { toPay, skipped } = classifyItems([mk("a", 1000, 0), mk("b", 1000, 1000), mk("c", 0, 0), mk("d", -50, 0), { ...mk("e", 500, 0), remaining_amount: "250.456" }]);
  assert.deepEqual(toPay.map((r) => [r.id, r.amount]), [["a", 1000], ["e", 250.46]]);
  assert.deepEqual(skipped.map((r) => r.id), ["b", "c", "d"]);
});

test("pays only remaining, one payment per employee, summary lists names", async () => {
  const s = fakeServer([mk("a", 1000, 0), mk("b", 800, 300), mk("c", 500, 500)]);
  const r = await runBulkPay({ ...s, opts });
  assert.deepEqual(r.paid.map((x) => [x.id, x.amount]), [["a", 1000], ["b", 500]]);
  assert.deepEqual(r.skipped.map((x) => x.id), ["c"]);
  assert.equal(r.failed.length, 0);
  assert.equal(s.calls.length, 2);
});

test("retry after full run pays nobody (settled rows skipped, no calls)", async () => {
  const s = fakeServer([mk("a", 1000, 0), mk("b", 800, 0)]);
  await runBulkPay({ ...s, opts });
  const before = s.calls.length;
  const r2 = await runBulkPay({ ...s, opts });
  assert.equal(r2.paid.length, 0);
  assert.equal(s.calls.length, before);
  assert.equal(r2.skipped.length, 2);
});

test("double click while running is rejected, nobody paid twice", async () => {
  const s = fakeServer([mk("a", 1000, 0), mk("b", 800, 0)]);
  const [r1, r2] = await Promise.all([runBulkPay({ ...s, opts }), runBulkPay({ ...s, opts })]);
  const busy = [r1, r2].filter((r) => r.busy);
  assert.equal(busy.length, 1);
  assert.equal(s.calls.length, 2);
  assert.deepEqual(s.state.map((i) => i.remaining_amount), [0, 0]);
});

test("one failure does not stop the rest; retry pays only the failed one", async () => {
  const s = fakeServer([mk("a", 1000, 0), mk("b", 800, 0), mk("c", 300, 0)], { failIds: ["b"] });
  const r = await runBulkPay({ ...s, opts });
  assert.deepEqual(r.paid.map((x) => x.id), ["a", "c"]);
  assert.deepEqual(r.failed.map((x) => [x.id, x.reason]), [["b", "رصيد العهدة لا يكفي"]]);
  const s2 = { ...s, payItem: fakeServer([]).payItem };
  // retry against same server state, failure cleared
  const ok = fakeServer(s.state.map((i) => ({ ...i })));
  const r2 = await runBulkPay({ ...ok, opts });
  assert.deepEqual(r2.paid.map((x) => x.id), ["b"]);
  void s2;
});

test("same idempotency key replays (e.g. lost response), reported as skipped not paid", async () => {
  const items = [mk("a", 1000, 0)];
  const s = fakeServer(items);
  // Simulate a lost response: server applied the payment but the client got an error, state stale.
  const stale = async () => items.map((i) => ({ ...i }));
  let first = true;
  const lossy = async (id, body) => { const r = await s.payItem(id, body); if (first) { first = false; throw new Error("network"); } return r; };
  const r1 = await runBulkPay({ fetchItems: stale, payItem: lossy, opts });
  assert.equal(r1.failed.length, 1);
  const r2 = await runBulkPay({ fetchItems: stale, payItem: s.payItem, opts });
  assert.equal(r2.paid.length, 0);
  assert.equal(r2.skipped[0].reason.includes("سابقًا"), true);
  assert.equal(s.state[0].remaining_amount, 0);
});

test("keys are uuid-shaped, deterministic and differ by source/amount", async () => {
  const a = await payloadKey(["x", "1", "10.00"]);
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(a, await payloadKey(["x", "1", "10.00"]));
  assert.notEqual(a, await payloadKey(["x", "1", "11.00"]));
});

test("previous-custody and bank do not send custody employee", async () => {
  const bodies = [];
  const items = [mk("a", 100, 0)];
  for (const o of [{ ...opts, settlementSource: "PREVIOUS_CUSTODY" }, { ...opts, paymentMethod: "BANK_TRANSFER" }]) {
    await runBulkPay({ fetchItems: async () => items, payItem: async (_i, b) => { bodies.push(b); }, opts: o });
  }
  assert.equal(bodies[0].fromCustody, false); assert.equal(bodies[0].custodyEmployeeId, null); assert.equal(bodies[0].settlementSource, "PREVIOUS_CUSTODY");
  assert.equal(bodies[1].fromCustody, false); assert.equal(bodies[1].settlementSource, "CURRENT_CUSTODY");
});

test("classifyItems skips items that are not approved yet", () => {
  const draft = { ...mk("x", 800, 0), approval_status: "DRAFT" };
  const { toPay, skipped } = classifyItems([mk("a", 1000, 0), draft]);
  assert.deepEqual(toPay.map((r) => r.id), ["a"]);
  assert.equal(skipped.find((r) => r.id === "x").reason, "لم يُجهّز راتبه بعد");
});

test("classifyItems falls back to period status when approval_status is absent", () => {
  const legacy = { id: "l", employee_name: "l", net_amount: 100, remaining_amount: 100 };
  assert.equal(classifyItems([legacy], "DRAFT").toPay.length, 0);
  assert.equal(classifyItems([legacy], "APPROVED").toPay.length, 1);
});
