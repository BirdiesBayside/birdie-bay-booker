// Shared rules for the First Session Free promotion.
// The promo email promises unused credit to someone who has never booked, so it
// must never go to a customer who has booked, spent the credit, or opted out.

export interface FirstSessionCandidate {
  hasBooking: boolean;
  hour_credit_balance?: number | null;
  deposit_balance?: number | null;
  marketing_opt_out?: boolean | null;
  unsubscribed?: boolean;
}

export function canReceiveFirstSessionEmail(c: FirstSessionCandidate): boolean {
  if (c.hasBooking) return false;
  if (c.marketing_opt_out || c.unsubscribed) return false;
  return Number(c.hour_credit_balance ?? 0) > 0 || Number(c.deposit_balance ?? 0) > 0;
}

const USER_BATCH = 100;
const PAGE_SIZE = 1000;

// Returns every user id (from the given list) that has a non-cancelled booking.
// Reads every page and throws on any error, so a failed or truncated lookup can
// never make a customer who has booked look like they haven't.
// deno-lint-ignore no-explicit-any
export async function fetchUsersWithBookings(supabase: any, userIds: string[]): Promise<Set<string>> {
  const booked = new Set<string>();
  for (let i = 0; i < userIds.length; i += USER_BATCH) {
    const batch = userIds.slice(i, i + USER_BATCH);
    for (let from = 0; ; from += PAGE_SIZE) {
      const { data, error } = await supabase
        .from("bookings")
        .select("user_id")
        .in("user_id", batch)
        .neq("status", "cancelled")
        .order("id")
        .range(from, from + PAGE_SIZE - 1);
      if (error) throw new Error(`Failed to check bookings: ${error.message}`);
      (data ?? []).forEach((b: { user_id: string }) => booked.add(b.user_id));
      if (!data || data.length < PAGE_SIZE) break;
    }
  }
  return booked;
}
