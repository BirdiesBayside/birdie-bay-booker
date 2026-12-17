import { test } from "node:test";
import assert from "node:assert/strict";
import { giftDeliveryPlan } from "../../supabase/functions/_shared/gift-delivery";

test("Both sends the buyer now but preserves Christmas recipient delivery", () => {
  assert.deepEqual(giftDeliveryPlan({ delivery_method: "both", scheduled_for: "2026-12-25" }, "2026-12-18"),
    { sendSender: true, sendRecipient: false, preserveSchedule: true });
});
test("Christmas delivery emails the recipient without repeating the buyer copy", () => {
  assert.deepEqual(giftDeliveryPlan({ delivery_method: "both", scheduled_for: "2026-12-25", sender_sent_at: "2026-12-18" }, "2026-12-25"),
    { sendSender: false, sendRecipient: true, preserveSchedule: false });
});
test("Print only delivers immediately even with a future selected date", () => {
  assert.deepEqual(giftDeliveryPlan({ delivery_method: "print_to_sender", scheduled_for: "2026-12-25" }, "2026-12-18"),
    { sendSender: true, sendRecipient: false, preserveSchedule: false });
});
test("Recipient only never sends before the chosen date", () => {
  assert.equal(giftDeliveryPlan({ delivery_method: "email_recipient", scheduled_for: "2026-12-25" }, "2026-12-18").sendRecipient, false);
});
test("Sender only cannot notify a recipient even when due", () => {
  assert.equal(giftDeliveryPlan({ delivery_method: "both" }, "2026-12-25", true).sendRecipient, false);
});
test("Retrying a failed future buyer copy does not notify the recipient or remove the schedule", () => {
  assert.deepEqual(giftDeliveryPlan({ delivery_method: "both", scheduled_for: "2026-12-25", sender_sent_at: null }, "2026-12-19", true),
    { sendSender: true, sendRecipient: false, preserveSchedule: true });
});
test("Retrying a successful buyer copy does not send another email", () => {
  assert.deepEqual(giftDeliveryPlan({ delivery_method: "both", scheduled_for: "2026-12-25", sender_sent_at: "2026-12-18" }, "2026-12-19", true),
    { sendSender: false, sendRecipient: false, preserveSchedule: true });
});