// Shared SQL for order material cost. A stock-count surplus reversal reduces the
// chosen order's material cost by quantity x reversal price. Orders without a
// reversal have no rows here, so their cost is unchanged.
export function stockCountReversalSql(orderExpr: string, dateRange?: { from: string; to: string }): string {
  const dateFilter = dateRange
    ? ` AND (${dateRange.from}::date IS NULL OR a.created_at::date BETWEEN ${dateRange.from}::date AND ${dateRange.to}::date)`
    : "";
  return `COALESCE((SELECT SUM(a.quantity*a.unit_price) FROM stock_count_allocations a WHERE a.order_id=${orderExpr} AND a.kind='SURPLUS_REVERSAL'${dateFilter}),0)`;
}
