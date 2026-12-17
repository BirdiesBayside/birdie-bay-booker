import { corsHeaders } from "npm:@supabase/supabase-js@2/cors";
import { createClient } from "npm:@supabase/supabase-js@2.57.2";
import { requireTrustedCaller } from "../_shared/require-admin.ts";

function brisbaneToday(): string {
  const now = new Date();
  const bris = new Date(now.getTime() + 10 * 60 * 60 * 1000);
  return bris.toISOString().slice(0, 10);
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  {
    const denied = await requireTrustedCaller(req, "process-scheduled-gift-cards");
    if (denied) return denied;
  }

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
  );

  const today = brisbaneToday();
  console.log(`[scheduled-gift-cards] Processing for Brisbane date: ${today}`);

  const { data: due, error } = await supabase
    .from("gift_cards")
    .select("id, recipient_email, amount, scheduled_for")
    .eq("status", "scheduled")
    .not("paid_at", "is", null)
    // Retry failed buyer copies on the next worker run, not weeks later
    // on the recipient date. Successful buyer copies remain excluded.
    .or(`scheduled_for.lte.${today},and(delivery_method.in.(both,print_to_sender),sender_sent_at.is.null)`);

  if (error) {
    console.error("[scheduled-gift-cards] Query error:", error);
    return new Response(JSON.stringify({ error: error.message }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  console.log(`[scheduled-gift-cards] ${due?.length || 0} gift cards due`);
  const results: any[] = [];

  for (const gc of due || []) {
    try {
      const { error: sendErr } = await supabase.functions.invoke("issue-gift-card", {
        body: {
          gift_card_id: gc.id,
          recipient_email: gc.recipient_email,
          amount: gc.amount,
          sender_only: !!gc.scheduled_for && gc.scheduled_for > today,
        },
      });
      if (sendErr) {
        console.error(`[scheduled-gift-cards] Send failed for ${gc.id}:`, sendErr);
        results.push({ id: gc.id, error: sendErr.message });
        continue;
      }
      // issue-gift-card owns delivery timestamps and redemption status.
      results.push({ id: gc.id, sent: true });
    } catch (e: any) {
      console.error(`[scheduled-gift-cards] Error for ${gc.id}:`, e);
      results.push({ id: gc.id, error: e.message });
    }
  }

  return new Response(
    JSON.stringify({ success: true, date: today, processed: results }),
    { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } }
  );
});
