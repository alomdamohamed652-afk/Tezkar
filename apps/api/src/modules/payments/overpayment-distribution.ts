/** Proportional split of an overpayment excess across the orders that carry the settlement.
 *  Money is handled in cents so the parts always close on the requested total; the rounding
 *  remainder lands on the largest weight, which is the order that already carries the biggest
 *  share of the settlement. */
export type DistributionWeight = { key: string; value: number };
export type DistributionPart = { key: string; amount: number };

export function distributeProportionally(total: number, weights: DistributionWeight[]): DistributionPart[] {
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
    byRemainder[index]!.cents += 1;
    remainder -= 1;
  }
  if (remainder > 0) byRemainder[0]!.cents += remainder;

  return rows.map(row => ({ key: row.key, amount: Math.round(row.cents) / 100 }));
}
