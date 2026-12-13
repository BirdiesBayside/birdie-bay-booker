import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeGiftEmail, isValidGiftEmail, resolveGiftRecipientEmail } from "../../supabase/functions/_shared/gift-email";

test("gift email validation accepts normal addresses after trimming and normalizing", () => {
  assert.equal(normalizeGiftEmail(" Dad+gift@Example.COM \u00a0"), "dad+gift@example.com");
  assert.equal(isValidGiftEmail(normalizeGiftEmail(" Dad+gift@Example.COM \u00a0")), true);
});
test("gift checkout rejects missing or malformed email addresses", () => {
  for (const email of ["", "dad", "dad@example", "dad @example.com", "dad@@example.com"]) {
    assert.equal(isValidGiftEmail(email), false, email);
  }
});
test("print delivery uses the sender when the optional recipient email is blank or spaces", () => {
  assert.equal(resolveGiftRecipientEmail("   ", " Buyer@Example.com ", "print_to_sender"), "buyer@example.com");
  assert.equal(resolveGiftRecipientEmail(" Dad@Example.com ", "buyer@example.com", "print_to_sender"), "dad@example.com");
});
test("direct recipient and both delivery never substitute the sender for a missing recipient", () => {
  for (const method of ["email_recipient", "both"]) {
    assert.equal(isValidGiftEmail(resolveGiftRecipientEmail("  ", "buyer@example.com", method)), false);
  }
});
