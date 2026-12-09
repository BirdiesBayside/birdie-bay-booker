import { test } from "node:test";
import assert from "node:assert/strict";
import { canReceiveFirstSessionEmail, fetchUsersWithBookings } from "../../supabase/functions/_shared/first-session-eligibility";

const fresh = { hasBooking: false, hour_credit_balance: 1, deposit_balance: 0, marketing_opt_out: false, unsubscribed: false };

test("a customer who has never booked and still holds the credit can receive it", () => {
  assert.equal(canReceiveFirstSessionEmail(fresh), true);
  assert.equal(canReceiveFirstSessionEmail({ ...fresh, hour_credit_balance: 0, deposit_balance: 35 }), true);
});
test("a customer who has booked never receives it again", () => {
  assert.equal(canReceiveFirstSessionEmail({ ...fresh, hasBooking: true }), false);
});
test("a customer who has already used the credit never receives it again", () => {
  assert.equal(canReceiveFirstSessionEmail({ ...fresh, hour_credit_balance: 0, deposit_balance: 0 }), false);
});
test("opted-out and unsubscribed customers are excluded", () => {
  assert.equal(canReceiveFirstSessionEmail({ ...fresh, marketing_opt_out: true }), false);
  assert.equal(canReceiveFirstSessionEmail({ ...fresh, unsubscribed: true }), false);
});

const fakeDb = (pages: Array<{ data: unknown; error: unknown }>) => {
  let call = 0;
  const q: Record<string, unknown> = {};
  for (const m of ["from", "select", "in", "neq", "order"]) q[m] = () => q;
  q.range = () => Promise.resolve(pages[call++]);
  return q;
};
test("booking lookup reads past the first 1,000 rows", async () => {
  const full = Array.from({ length: 1000 }, () => ({ user_id: "heavy" }));
  const booked = await fetchUsersWithBookings(fakeDb([{ data: full, error: null }, { data: [{ user_id: "late" }], error: null }]), ["heavy", "late"]);
  assert.deepEqual([...booked].sort(), ["heavy", "late"]);
});
test("a failed booking lookup stops the run instead of treating customers as unbooked", async () => {
  await assert.rejects(fetchUsersWithBookings(fakeDb([{ data: null, error: { message: "boom" } }]), ["a"]));
});
