import { createClient } from "npm:@supabase/supabase-js@2.45.0";
import { TTLockClient, getTTLockCredentials, registerTTLockUser } from "../_shared/ttlock.ts";
import { requireTrustedCaller } from "../_shared/require-admin.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const supabase = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

const BNE_OFFSET = "+10:00"; // Australia/Brisbane, no DST

interface Settings {
  mode: "fixed" | "daily" | "per_booking" | "unstaffed_only";
  fixed_code: string;
  code_length: number;
  append_hash: boolean;
  valid_from_minutes_before: number;
  valid_until_minutes_after: number;
  provider: "manual" | "ttlock";
  ttlock_lock_id: string | null;
  ttlock_region: string;
  enabled: boolean;
}

async function getSettings(): Promise<Settings> {
  const { data } = await supabase
    .from("door_access_settings")
    .select("*")
    .eq("id", "global")
    .maybeSingle();
  return (data || {
    mode: "fixed",
    fixed_code: "007675",
    code_length: 6,
    append_hash: true,
    valid_from_minutes_before: 20,
    valid_until_minutes_after: 1,
    provider: "manual",
    ttlock_lock_id: null,
    ttlock_region: "eu",
    enabled: false,
  }) as Settings;
}

async function logEvent(
  doorCodeId: string | null,
  bookingId: string | null,
  eventType: string,
  detail: Record<string, unknown> = {},
) {
  await supabase.from("door_code_events").insert({
    door_code_id: doorCodeId,
    booking_id: bookingId,
    event_type: eventType,
    detail,
  });
}

function bookingWindow(booking: any, s: Settings) {
  const startMs = Date.parse(`${booking.booking_date}T${booking.start_time}${BNE_OFFSET}`);
  const endMs = Date.parse(`${booking.booking_date}T${booking.end_time}${BNE_OFFSET}`);
  return {
    validFrom: new Date(startMs - s.valid_from_minutes_before * 60_000),
    validUntil: new Date(endMs + s.valid_until_minutes_after * 60_000),
    startMs,
    endMs,
  };
}

/** Numeric code that doesn't clash with any other live code or the fixed code. */
async function generateUniqueCode(s: Settings): Promise<string> {
  // HARD RULE: this keypad only ever accepts 6-digit codes. The cloud returns
  // success for other lengths but the device never takes them (stuck at delivery
  // phase 11, no slot assigned), so any other length is a silently dead code.
  const len = 6;
  const max = 10 ** len;
  const fixedDigits = (s.fixed_code || "").replace(/\D/g, "");

  const { data: live } = await supabase
    .from("door_codes")
    .select("code")
    .gt("valid_until", new Date(Date.now() - 24 * 3600 * 1000).toISOString());
  const taken = new Set<string>((live || []).map((r: any) => r.code));
  if (fixedDigits) taken.add(fixedDigits);

  for (let i = 0; i < 200; i++) {
    const n = Math.floor(Math.random() * max);
    const code = String(n).padStart(len, "0");
    if (code === "0".repeat(len) || code === "1".repeat(len)) continue;
    if (!taken.has(code)) return code;
  }
  throw new Error("Could not generate a unique door code");
}

async function getTTLock(s: Settings, force = false): Promise<TTLockClient | null> {
  if (!force && (s.provider !== "ttlock" || !s.enabled)) return null;
  const creds = getTTLockCredentials();
  if (!creds || !s.ttlock_lock_id) return null;
  return new TTLockClient({
    ...creds,
    region: s.ttlock_region || "eu",
    lockId: s.ttlock_lock_id,
  });
}

/**
 * Staff test code — a real per-booking-style code pushed to the keypad with an
 * explicit window, without touching live customer settings. Works even while
 * "Push codes to the keypad" is off, so testing can't affect real bookings.
 */
async function issueTestCode(opts: {
  valid_from: string;
  valid_until: string;
  code?: string;
  label?: string;
}) {
  const s = await getSettings();
  const validFrom = new Date(opts.valid_from);
  const validUntil = new Date(opts.valid_until);
  if (isNaN(validFrom.getTime()) || isNaN(validUntil.getTime())) {
    return { success: false, error: "Invalid valid_from / valid_until" };
  }
  if (validUntil <= validFrom) {
    return { success: false, error: "End time must be after start time" };
  }

  const requested = (opts.code || "").replace(/\D/g, "");
  if (requested && requested.length !== 6) {
    return {
      success: false,
      error: `Code must be exactly 6 digits — this keypad silently ignores any other length (got ${requested.length}).`,
    };
  }
  const code = requested || (await generateUniqueCode(s));
  const label = opts.label || "Staff test";

  const { data: inserted, error } = await supabase
    .from("door_codes")
    .insert({
      booking_id: null,
      user_id: null,
      code,
      scope: "test",
      valid_from: validFrom.toISOString(),
      valid_until: validUntil.toISOString(),
      status: "pending",
      provider: "ttlock",
    })
    .select()
    .single();
  if (error) return { success: false, error: error.message };

  const lock = await getTTLock(s, true);
  if (!lock) {
    await supabase
      .from("door_codes")
      .update({ status: "failed", last_error: "TTLock credentials or lock ID missing" })
      .eq("id", inserted.id);
    return { success: false, error: "TTLock credentials or lock ID missing", code };
  }

  const startedAt = Date.now();
  try {
    const { ref, via } = await lock.issueTempPassword({
      code,
      name: label.slice(0, 30),
      effectiveTime: validFrom,
      invalidTime: validUntil,
    });
    const ms = Date.now() - startedAt;
    await supabase
      .from("door_codes")
      .update({ status: "active", provider_ref: ref, last_error: null })
      .eq("id", inserted.id);
    await logEvent(inserted.id, null, "test_issued", { ref, via, ms, label });
    return {
      success: true,
      code,
      door_code_id: inserted.id,
      via,
      push_ms: ms,
      valid_from: validFrom.toISOString(),
      valid_until: validUntil.toISOString(),
    };
  } catch (e) {
    const msg = (e as Error).message;
    await supabase
      .from("door_codes")
      .update({ status: "failed", last_error: msg })
      .eq("id", inserted.id);
    await logEvent(inserted.id, null, "test_push_failed", { error: msg });
    return { success: false, error: msg, code, door_code_id: inserted.id };
  }
}

/**
 * Named staff / contractor code.
 * TTLock has no true "permanent" passcode via the cloud API here — the only
 * permanent code is the one programmed on the lock itself. So a permanent code
 * here is a period passcode with the expiry pushed 10 years out, which behaves
 * identically and can still be revoked instantly.
 */
async function issueNamedCode(opts: {
  label: string;
  code?: string;
  permanent?: boolean;
  valid_from?: string;
  valid_until?: string;
}) {
  const s = await getSettings();
  const label = (opts.label || "").trim();
  if (!label) return { success: false, error: "Name is required" };

  const permanent = opts.permanent !== false;
  const validFrom = opts.valid_from ? new Date(opts.valid_from) : new Date();
  const validUntil = permanent
    ? new Date(Date.now() + 10 * 365 * 24 * 3600 * 1000)
    : new Date(opts.valid_until || "");
  if (isNaN(validFrom.getTime()) || isNaN(validUntil.getTime())) {
    return { success: false, error: "Invalid start/end date" };
  }
  if (validUntil <= validFrom) return { success: false, error: "End must be after start" };

  const requested = (opts.code || "").replace(/\D/g, "");
  if (requested && requested.length !== 6) {
    return {
      success: false,
      error: `Code must be exactly 6 digits — this keypad silently ignores any other length (got ${requested.length}).`,
    };
  }
  const code = requested || (await generateUniqueCode(s));

  const { data: inserted, error } = await supabase
    .from("door_codes")
    .insert({
      booking_id: null,
      user_id: null,
      code,
      label,
      scope: "staff",
      is_permanent: permanent,
      valid_from: validFrom.toISOString(),
      valid_until: validUntil.toISOString(),
      status: "pending",
      provider: "ttlock",
    })
    .select()
    .single();
  if (error) return { success: false, error: error.message };

  const lock = await getTTLock(s, true);
  if (!lock) {
    await supabase
      .from("door_codes")
      .update({ status: "failed", last_error: "TTLock credentials or lock ID missing" })
      .eq("id", inserted.id);
    return { success: false, error: "TTLock credentials or lock ID missing", code };
  }

  try {
    const { ref, via } = await lock.issueTempPassword({
      code,
      name: label.slice(0, 30),
      effectiveTime: validFrom,
      invalidTime: validUntil,
    });
    await supabase
      .from("door_codes")
      .update({ status: "active", provider_ref: ref, last_error: null })
      .eq("id", inserted.id);
    await logEvent(inserted.id, null, "staff_code_issued", { ref, via, label, permanent });
    return {
      success: true,
      code,
      door_code_id: inserted.id,
      via,
      label,
      permanent,
      valid_until: validUntil.toISOString(),
    };
  } catch (e) {
    const msg = (e as Error).message;
    await supabase
      .from("door_codes")
      .update({ status: "failed", last_error: msg })
      .eq("id", inserted.id);
    await logEvent(inserted.id, null, "staff_code_failed", { error: msg, label });
    return { success: false, error: msg, code, door_code_id: inserted.id };
  }
}

/**
 * Push the settings "fixed code" to the keypad as a long-lived passcode.
 * Without this the fixed code is only ever *displayed* in emails/SMS — it never
 * reaches the lock, so customers get a code the keypad has never heard of.
 */
async function pushFixedCode() {
  const s = await getSettings();
  const digits = (s.fixed_code || "").replace(/\D/g, "");
  if (digits.length !== 6) {
    return {
      success: false,
      error: `Fixed code must be exactly 6 digits (got ${digits.length}) — this keypad ignores any other length.`,
    };
  }

  const LABEL = "Fixed door code";

  // Remove any previous fixed code from the lock (different digits, or a stale push)
  const { data: existing } = await supabase
    .from("door_codes")
    .select("*")
    .eq("scope", "staff")
    .eq("label", LABEL)
    .in("status", ["pending", "active"]);
  for (const row of existing || []) {
    await revokeCode(row, s, "fixed code replaced");
  }

  return await issueNamedCode({ label: LABEL, code: digits, permanent: true });
}

/**
 * BACK-END ONLY capacity probe.
 * Pushes a batch of real 6-digit codes to the keypad so we can find out how
 * many the device will actually hold at once. Deliberately not exposed in the
 * UI — call via the edge function with { action: "capacity_probe", count }.
 * Codes are labelled "PROBE n" so they can all be wiped with
 * { action: "capacity_probe_cleanup" }.
 */
async function capacityProbe(opts: { count?: number; hours?: number; sample_every?: number }) {
  const s = await getSettings();
  const count = Math.min(Math.max(opts.count ?? 25, 1), 50);
  const hours = Math.min(Math.max(opts.hours ?? 48, 1), 24 * 30);
  const sampleEvery = opts.sample_every ?? 10;

  const lock = await getTTLock(s, true);
  if (!lock) return { success: false, error: "TTLock credentials or lock ID missing" };

  // Continue numbering from any probe codes already live
  const { count: existing } = await supabase
    .from("door_codes")
    .select("id", { count: "exact", head: true })
    .eq("scope", "probe");
  let index = (existing || 0) + 1;

  const validFrom = new Date(Date.now() - 60_000);
  const validUntil = new Date(Date.now() + hours * 3600 * 1000);

  const issued: { index: number; code: string }[] = [];
  const samples: { index: number; code: string }[] = [];
  let firstFailure: { index: number; error: string } | null = null;

  for (let i = 0; i < count; i++, index++) {
    const code = await generateUniqueCode(s);
    const label = `PROBE ${index}`;
    const { data: inserted, error } = await supabase
      .from("door_codes")
      .insert({
        booking_id: null,
        user_id: null,
        code,
        label,
        scope: "probe",
        valid_from: validFrom.toISOString(),
        valid_until: validUntil.toISOString(),
        status: "pending",
        provider: "ttlock",
      })
      .select()
      .single();
    if (error) {
      firstFailure = { index, error: error.message };
      break;
    }

    try {
      const { ref } = await lock.issueTempPassword({
        code,
        name: label,
        effectiveTime: validFrom,
        invalidTime: validUntil,
      });
      await supabase
        .from("door_codes")
        .update({ status: "active", provider_ref: ref, last_error: null })
        .eq("id", inserted.id);
      issued.push({ index, code });
      if (index % sampleEvery === 0) samples.push({ index, code });
    } catch (e) {
      const msg = (e as Error).message;
      await supabase
        .from("door_codes")
        .update({ status: "failed", last_error: msg })
        .eq("id", inserted.id);
      await logEvent(inserted.id, null, "probe_push_failed", { error: msg, index });
      firstFailure = { index, error: msg };
      break;
    }
    // gentle pacing so TTLock doesn't rate-limit us
    await new Promise((r) => setTimeout(r, 200));
  }

  const { count: totalActive } = await supabase
    .from("door_codes")
    .select("id", { count: "exact", head: true })
    .eq("scope", "probe")
    .eq("status", "active");

  return {
    success: !firstFailure,
    issued_this_batch: issued.length,
    total_probe_codes_active: totalActive || 0,
    next_index: index,
    samples,
    all_codes: issued,
    first_failure: firstFailure,
    valid_until: validUntil.toISOString(),
  };
}

/** Wipes every probe code from the keypad and marks them revoked. */
async function capacityProbeCleanup() {
  const s = await getSettings();
  const lock = await getTTLock(s, true);
  const { data: rows } = await supabase
    .from("door_codes")
    .select("*")
    .eq("scope", "probe")
    .in("status", ["pending", "active", "failed"]);

  let removed = 0;
  const errors: string[] = [];
  for (const row of rows || []) {
    if (lock && row.provider_ref) {
      try {
        await lock.deleteTempPassword(row.provider_ref);
        removed++;
      } catch (e) {
        errors.push(`${row.code}: ${(e as Error).message}`);
      }
    }
    await supabase.from("door_codes").update({ status: "revoked" }).eq("id", row.id);
  }
  return { success: true, cleared: (rows || []).length, removed_from_keypad: removed, errors };
}





/** Whether this booking should get its own code, given the mode. */
async function shouldIssueForBooking(booking: any, s: Settings): Promise<boolean> {
  if (s.mode === "per_booking") return true;
  if (s.mode === "unstaffed_only") {
    const dow = new Date(`${booking.booking_date}T00:00:00${BNE_OFFSET}`).getUTCDay();
    const { data: staffed } = await supabase
      .from("staffed_hours")
      .select("is_staffed, start_time, end_time")
      .eq("day_of_week", dow)
      .maybeSingle();
    if (!staffed || !(staffed as any).is_staffed) return true;
    const st = (staffed as any).start_time as string;
    const en = (staffed as any).end_time as string;
    // Unstaffed if the booking starts before staff arrive or ends after they leave
    return booking.start_time < st || booking.end_time > en;
  }
  return false;
}

async function pushToProvider(codeRow: any, s: Settings, bookingLabel: string) {
  const lock = await getTTLock(s);
  if (!lock) {
    await supabase
      .from("door_codes")
      .update({ status: "active", provider: "manual", last_error: null })
      .eq("id", codeRow.id);
    await logEvent(codeRow.id, codeRow.booking_id, "issued_manual", { code: codeRow.code });
    return { pushed: false };
  }
  try {
    const { ref, via } = await lock.issueTempPassword({
      code: codeRow.code,
      name: bookingLabel.slice(0, 30),
      effectiveTime: new Date(codeRow.valid_from),
      invalidTime: new Date(codeRow.valid_until),
    });
    await supabase
      .from("door_codes")
      .update({ status: "active", provider: "ttlock", provider_ref: ref, last_error: null })
      .eq("id", codeRow.id);
    await logEvent(codeRow.id, codeRow.booking_id, "issued_ttlock", { ref, via });
    return { pushed: true, ref };
  } catch (e) {
    const msg = (e as Error).message;
    await supabase
      .from("door_codes")
      .update({ status: "pending", last_error: msg })
      .eq("id", codeRow.id);
    await logEvent(codeRow.id, codeRow.booking_id, "push_failed", { error: msg });
    return { pushed: false, error: msg };
  }
}

async function revokeCode(codeRow: any, s: Settings, reason: string) {
  const lock = await getTTLock(s, codeRow.scope === "test" || codeRow.scope === "staff");

  let removalError: string | null = null;
  if (lock && codeRow.provider === "ttlock" && codeRow.provider_ref) {
    try {
      await lock.deleteTempPassword(codeRow.provider_ref);
    } catch (e) {
      removalError = (e as Error).message;
      await logEvent(codeRow.id, codeRow.booking_id, "revoke_failed", { error: removalError });
    }
  }
  // If the keypad removal failed we still mark it revoked locally, but keep the
  // error so the sync sweep retries — otherwise a "revoked" code could still
  // physically open the door.
  await supabase
    .from("door_codes")
    .update({ status: "revoked", last_error: removalError })
    .eq("id", codeRow.id);
  await logEvent(codeRow.id, codeRow.booking_id, "revoked", {
    reason,
    removed_from_keypad: !removalError,
  });
}

async function issueForBooking(bookingId: string, force = false) {
  const s = await getSettings();
  const { data: booking } = await supabase
    .from("bookings")
    .select("id, user_id, booking_date, start_time, end_time, status, bay_id")
    .eq("id", bookingId)
    .maybeSingle();
  if (!booking) return { success: false, error: "Booking not found" };
  if (booking.status !== "confirmed") return { success: false, error: "Booking not confirmed" };

  if (!force && !(await shouldIssueForBooking(booking, s))) {
    return { success: true, skipped: true, reason: `mode=${s.mode}` };
  }

  const { validFrom, validUntil } = bookingWindow(booking, s);

  // Existing live code for this booking? Just re-sync its window (extend case).
  const { data: existing } = await supabase
    .from("door_codes")
    .select("*")
    .eq("booking_id", bookingId)
    .in("status", ["pending", "active"])
    .maybeSingle();

  if (existing) {
    const changed =
      existing.valid_from !== validFrom.toISOString() ||
      existing.valid_until !== validUntil.toISOString();
    if (changed) {
      await supabase
        .from("door_codes")
        .update({ valid_from: validFrom.toISOString(), valid_until: validUntil.toISOString() })
        .eq("id", existing.id);
      await logEvent(existing.id, bookingId, "window_updated", {
        valid_from: validFrom.toISOString(),
        valid_until: validUntil.toISOString(),
      });
      // Re-push so the keypad matches the new window (same code, new expiry)
      const lock = await getTTLock(s);
      if (lock && existing.provider_ref) {
        try {
          await lock.deleteTempPassword(existing.provider_ref);
        } catch { /* best effort */ }
      }
      const refreshed = { ...existing, valid_from: validFrom.toISOString(), valid_until: validUntil.toISOString() };
      await pushToProvider(refreshed, s, `Booking ${booking.booking_date}`);
    }
    return { success: true, code: existing.code, updated: changed };
  }

  const code = await generateUniqueCode(s);
  const { data: inserted, error } = await supabase
    .from("door_codes")
    .insert({
      booking_id: bookingId,
      user_id: booking.user_id,
      code,
      scope: "booking",
      valid_from: validFrom.toISOString(),
      valid_until: validUntil.toISOString(),
      status: "pending",
      provider: s.provider,
    })
    .select()
    .single();
  if (error) return { success: false, error: error.message };

  const push = await pushToProvider(inserted, s, `Booking ${booking.booking_date}`);
  return { success: true, code, ...push };
}

async function revokeForBooking(bookingId: string, reason: string) {
  const s = await getSettings();
  const { data: rows } = await supabase
    .from("door_codes")
    .select("*")
    .eq("booking_id", bookingId)
    .in("status", ["pending", "active"]);
  for (const row of rows || []) await revokeCode(row, s, reason);
  return { success: true, revoked: (rows || []).length };
}

/**
 * Reconciliation pass — the safety net.
 * - expires codes whose window has passed
 * - retries failed pushes
 * - re-derives windows straight from the live booking row (catches extends /
 *   reschedules that never called us)
 * - revokes codes for bookings that are no longer confirmed
 */
async function syncAll() {
  const s = await getSettings();
  const now = new Date();
  let expired = 0, retried = 0, corrected = 0, revoked = 0;

  // Expire finished codes
  const { data: past } = await supabase
    .from("door_codes")
    .select("*")
    .in("status", ["pending", "active"])
    .lt("valid_until", now.toISOString());
  for (const row of past || []) {
    const lock = await getTTLock(s, row.scope === "test" || row.scope === "staff");

    if (lock && row.provider_ref) {
      try { await lock.deleteTempPassword(row.provider_ref); } catch { /* best effort */ }
    }
    await supabase.from("door_codes").update({ status: "expired" }).eq("id", row.id);
    await logEvent(row.id, row.booking_id, "expired", {});
    expired++;
  }

  // Live codes: verify against their booking
  const { data: live } = await supabase
    .from("door_codes")
    .select("*")
    .in("status", ["pending", "active"])
    .gte("valid_until", now.toISOString());

  for (const row of live || []) {
    if (!row.booking_id) continue;
    const { data: booking } = await supabase
      .from("bookings")
      .select("id, booking_date, start_time, end_time, status")
      .eq("id", row.booking_id)
      .maybeSingle();

    if (!booking || booking.status !== "confirmed") {
      await revokeCode(row, s, "booking no longer confirmed");
      revoked++;
      continue;
    }

    const { validFrom, validUntil } = bookingWindow(booking, s);
    if (
      row.valid_from !== validFrom.toISOString() ||
      row.valid_until !== validUntil.toISOString()
    ) {
      await supabase
        .from("door_codes")
        .update({ valid_from: validFrom.toISOString(), valid_until: validUntil.toISOString() })
        .eq("id", row.id);
      await logEvent(row.id, row.booking_id, "window_corrected", {
        valid_until: validUntil.toISOString(),
      });
      const lock = await getTTLock(s);
      if (lock && row.provider_ref) {
        try { await lock.deleteTempPassword(row.provider_ref); } catch { /* best effort */ }
      }
      await pushToProvider(
        { ...row, valid_from: validFrom.toISOString(), valid_until: validUntil.toISOString() },
        s,
        `Booking ${booking.booking_date}`,
      );
      corrected++;
      continue;
    }

    if (row.status === "pending" && s.provider === "ttlock" && s.enabled) {
      await pushToProvider(row, s, `Booking ${booking.booking_date}`);
      retried++;
    }
  }

  // Retry keypad removal for codes revoked locally but still present on the
  // device, while they are still inside their validity window.
  let reRevoked = 0;
  const { data: stuckRevoked } = await supabase
    .from("door_codes")
    .select("*")
    .eq("status", "revoked")
    .not("provider_ref", "is", null)
    .not("last_error", "is", null)
    .gte("valid_until", now.toISOString());
  for (const row of stuckRevoked || []) {
    const lock = await getTTLock(s, row.scope === "test" || row.scope === "staff");
    if (!lock) break;
    try {
      await lock.deleteTempPassword(row.provider_ref);
      await supabase.from("door_codes").update({ last_error: null }).eq("id", row.id);
      await logEvent(row.id, row.booking_id, "revoke_retry_succeeded", {});
      reRevoked++;
    } catch { /* keep last_error, try again next sweep */ }
  }

  // Backfill: confirmed upcoming bookings that should have a code but don't
  if (s.mode === "per_booking" || s.mode === "unstaffed_only") {
    const todayBne = new Date(Date.now() + 10 * 3600 * 1000).toISOString().slice(0, 10);
    const { data: upcoming } = await supabase
      .from("bookings")
      .select("id, booking_date, start_time, end_time, status, user_id")
      .eq("status", "confirmed")
      .gte("booking_date", todayBne)
      .limit(500);
    for (const b of upcoming || []) {
      const { validFrom } = bookingWindow(b, s);
      if (validFrom.getTime() > Date.now() + 24 * 3600 * 1000) continue;
      const { data: has } = await supabase
        .from("door_codes")
        .select("id")
        .eq("booking_id", b.id)
        .in("status", ["pending", "active"])
        .maybeSingle();
      if (!has) await issueForBooking(b.id);
    }
  }

  return { success: true, expired, retried, corrected, revoked, reRevoked };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  {
    const denied = await requireTrustedCaller(req, "door-code-manager");
    if (denied) return denied;
  }

  try {
    const body = await req.json().catch(() => ({}));
    const action = body.action || "sync";
    let result: unknown;

    switch (action) {
      case "issue":
        result = await issueForBooking(body.booking_id, !!body.force);
        break;
      case "refresh": // extend / reschedule — same code, new window
        result = await issueForBooking(body.booking_id, !!body.force);
        break;
      case "revoke":
        if (body.door_code_id) {
          const s = await getSettings();
          const { data: row } = await supabase
            .from("door_codes")
            .select("*")
            .eq("id", body.door_code_id)
            .maybeSingle();
          if (row) await revokeCode(row, s, body.reason || "manual");
          result = { success: true };
        } else {
          result = await revokeForBooking(body.booking_id, body.reason || "manual");
        }
        break;
      case "issue_test":
        result = await issueTestCode({
          valid_from: body.valid_from,
          valid_until: body.valid_until,
          code: body.code,
          label: body.label,
        });
        break;
      case "issue_named":
        result = await issueNamedCode({
          label: body.label,
          code: body.code,
          permanent: body.permanent,
          valid_from: body.valid_from,
          valid_until: body.valid_until,
        });
        break;

      case "push_fixed_code":
        result = await pushFixedCode();
        break;

      case "capacity_probe":
        result = await capacityProbe({
          count: body.count,
          hours: body.hours,
          sample_every: body.sample_every,
        });
        break;
      case "capacity_probe_cleanup":
        result = await capacityProbeCleanup();
        break;

      case "sync":
        result = await syncAll();
        break;

      case "test": {
        const s = await getSettings();
        const creds = getTTLockCredentials();
        if (!creds) {
          result = {
            success: false,
            error:
              "TTLOCK_CLIENT_ID / TTLOCK_CLIENT_SECRET / TTLOCK_USERNAME / TTLOCK_PASSWORD not configured",
          };
          break;
        }
        const client = new TTLockClient({
          ...creds,
          region: s.ttlock_region || "eu",
          lockId: s.ttlock_lock_id,
        });
        const locks = await client
          .listLocks()
          .catch((e) => ({ error: (e as Error).message }));
        const detail = s.ttlock_lock_id
          ? await client.getLock().catch((e) => ({ error: (e as Error).message }))
          : { error: "No lock ID saved in settings" };
        result = { success: true, capabilities: { locks, lock: detail } };
        break;
      }
      case "device_passwords": {
        const s = await getSettings();
        const lock = await getTTLock(s, true);
        if (!lock) {
          result = { success: false, error: "TTLock credentials or lock ID missing" };
          break;
        }
        const list = await lock
          .listTempPasswords()
          .catch((e) => ({ error: (e as Error).message }));
        result = { success: true, passwords: list };
        break;
      }
      case "register_user": {
        const creds = getTTLockCredentials();
        if (!creds) {
          result = { success: false, error: "TTLOCK_CLIENT_ID / TTLOCK_CLIENT_SECRET not configured" };
          break;
        }
        if (!body.username || !body.password) {
          result = { success: false, error: "username and password are required" };
          break;
        }
        const s = await getSettings();
        try {
          const reg = await registerTTLockUser({
            clientId: creds.clientId,
            clientSecret: creds.clientSecret,
            username: String(body.username).replace(/[^a-zA-Z0-9]/g, ""),
            password: String(body.password),
            region: s.ttlock_region || "eu",
          });
          await logEvent(null, null, "ttlock_user_registered", { username: reg.username });
          result = { success: true, ...reg };
        } catch (e) {
          result = { success: false, error: (e as Error).message };
        }
        break;
      }
      case "unlock": {
        const s = await getSettings();
        const lock = await getTTLock(s);
        if (!lock) {
          result = { success: false, error: "TTLock provider not enabled/configured" };
          break;
        }
        await lock.unlockNow();
        await logEvent(null, null, "remote_unlock", {});
        result = { success: true };
        break;
      }
      default:
        result = { success: false, error: `Unknown action: ${action}` };
    }

    return new Response(JSON.stringify(result), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (e) {
    console.error("[door-code-manager]", e);
    return new Response(
      JSON.stringify({ success: false, error: (e as Error).message }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  }
});
