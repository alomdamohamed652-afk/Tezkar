/**
 * Display-only mirror of the API split in
 * apps/api/src/modules/payments/overpayment-distribution.ts.
 * The API recomputes the split when the settlement is saved, so this copy only
 * drives the preview under the settlement amount.
 */
export function distributeProportionally(total, weights) {
  const totalCents = Math.round(Number(total) * 100);
  if (!Number.isFinite(totalCents) || totalCents <= 0) return [];
  const usable = weights
    .map((weight, index) => ({ key: weight.key, value: Number(weight.value), index }))
    .filter(weight => Number.isFinite(weight.value) && weight.value > 0);
  if (!usable.length) return [];
  const weightSum = usable.reduce((sum, weight) => sum + weight.value, 0);
  if (!(weightSum > 0)) return [];
  const rows = usable.map(weight => {
    const exact = (totalCents * weight.value) / weightSum;
    const cents = Math.floor(exact);
    return { key: weight.key, value: weight.value, index: weight.index, cents, fraction: exact - cents };
  });
  let remainder = totalCents - rows.reduce((sum, row) => sum + row.cents, 0);
  const byRemainder = [...rows].sort((left, right) => {
    if (Math.abs(right.fraction - left.fraction) > 1e-9) return right.fraction - left.fraction;
    if (right.value !== left.value) return right.value - left.value;
    return left.index - right.index;
  });
  for (let index = 0; index < byRemainder.length && remainder > 0; index += 1) {
    byRemainder[index].cents += 1;
    remainder -= 1;
  }
  if (remainder > 0) byRemainder[0].cents += remainder;
  return rows.map(row => ({ key: row.key, amount: Math.round(row.cents) / 100 }));
}

/** Splits an over-available settlement into the covered part and the order-borne excess. */
export function orderBornePreview({ amount, limit, orders }) {
  const requested = Number(amount);
  const covered = Math.round(Math.max(0, Number(limit) || 0) * 100) / 100;
  if (!Number.isFinite(requested) || requested <= 0) return null;
  const excess = Math.round(Math.max(0, requested - covered) * 100) / 100;
  const weights = (orders || [])
    .filter(order => Number(order.remaining) > 0.009)
    .map(order => ({ key: order.orderId, value: Number(order.remaining) }));
  const shares = excess > 0.009 ? distributeProportionally(excess, weights) : [];
  const byId = new Map((orders || []).map(order => [order.orderId, order]));
  return {
    covered,
    excess,
    canDistribute: shares.length > 0,
    parts: shares.map(share => ({
      orderId: share.key,
      orderCode: byId.get(share.key)?.orderCode ?? "",
      orderName: byId.get(share.key)?.orderName ?? "",
      amount: share.amount
    }))
  };
}
