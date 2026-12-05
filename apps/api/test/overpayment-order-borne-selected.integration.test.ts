import { test } from "node:test";
import { runOrderBorneCase } from "./helpers/order-borne-settlement.js";

const adminUrl = process.env.TEST_DATABASE_URL;

test("order-borne overpayment over selected production records: record reads the full amount, worker closes at zero, excess rides the orders once", {
  skip: !adminUrl && "TEST_DATABASE_URL not set"
}, async () => {
  await runOrderBorneCase("SELECTED_PRODUCTION");
});
