import { createClient } from "npm:@supabase/supabase-js@2.57.2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  try {
    // Public form endpoint: trust nothing in the body except the id, and only
    // email a questionnaire that exists and has actually been submitted.
    const body = await req.json().catch(() => ({}));
    const submissionId = String(body?.submissionId ?? "");
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(submissionId)) {
      return new Response(JSON.stringify({ error: "Invalid submission" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const { data: row, error: rowError } = await supabase
      .from("sim_centre_submissions")
      .select("data, trading_name, contact_email, completed_at")
      .eq("id", submissionId)
      .maybeSingle();
    if (rowError) throw rowError;
    if (!row || !row.completed_at) {
      return new Response(JSON.stringify({ error: "Submission not found" }), {
        status: 404,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    const data = (row.data ?? {}) as Record<string, unknown>;
    const tradingName = row.trading_name || data.biz_trading || null;
    const contactEmail = row.contact_email || data.contact_email || null;
    const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY");
    if (!RESEND_API_KEY) throw new Error("Missing RESEND_API_KEY");

    const safe = (s: unknown) =>
      String(s ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");

    const rows = Object.entries(data || {})
      .map(
        ([k, v]) =>
          `<tr><td style="padding:6px 10px;border-bottom:1px solid #eee;font-weight:600;color:#1F4C25;vertical-align:top;width:240px;">${safe(
            k,
          )}</td><td style="padding:6px 10px;border-bottom:1px solid #eee;color:#222;white-space:pre-wrap;">${safe(
            v,
          )}</td></tr>`,
      )
      .join("");

    const html = `
      <div style="font-family:Arial,sans-serif;max-width:780px;margin:0 auto;padding:20px;background:#FFF5E4;">
        <div style="background:#1F4C25;color:#fff;padding:18px 22px;border-radius:12px 12px 0 0;">
          <h2 style="margin:0;font-size:20px;">Sim Centre Questionnaire Submission</h2>
          <p style="margin:6px 0 0;font-size:14px;opacity:.9;">${safe(tradingName) || "(no trading name)"} — ${safe(contactEmail) || "(no contact email)"}</p>
        </div>
        <div style="background:#fff;padding:18px 22px;border:1px solid #e5e5e5;border-top:none;border-radius:0 0 12px 12px;">
          <p style="margin:0 0 10px;color:#555;font-size:13px;">Submission ID: <code>${safe(submissionId)}</code></p>
          <table style="width:100%;border-collapse:collapse;font-size:13px;">${rows}</table>
        </div>
      </div>`;

    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${RESEND_API_KEY}`,
      },
      body: JSON.stringify({
        from: "Bayside Questionnaire <noreply@birdiesbayside.com.au>",
        to: ["sam@baysidegolf.com.au"],
        reply_to: contactEmail || undefined,
        subject: `New Sim Centre Questionnaire — ${tradingName || "Submission"}`,
        html,
      }),
    });

    if (!res.ok) {
      const err = await res.text();
      console.error("Resend error:", err);
      return new Response(JSON.stringify({ ok: false, error: err }), {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    return new Response(JSON.stringify({ ok: true }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (e) {
    console.error(e);
    return new Response(JSON.stringify({ error: (e as Error).message }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
