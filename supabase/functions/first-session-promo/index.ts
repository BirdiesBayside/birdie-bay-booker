import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { createClient } from "npm:@supabase/supabase-js@2.57.2";
import { Resend } from "npm:resend@2.0.0";
import { fetchUsersWithBookings } from "../_shared/first-session-eligibility.ts";
import { requireTrustedCaller } from "../_shared/require-admin.ts";

const resend = new Resend(Deno.env.get("RESEND_API_KEY"));

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

interface RequestBody {
  force?: boolean;
  threshold?: number;
  dry_run?: boolean;
}

interface EligibleUser {
  id: string;
  user_id: string;
  email: string;
  first_name: string;
  last_name: string;
  hour_credit_balance: number;
}

const logStep = (step: string, details?: unknown) => {
  const detailsStr = details ? ` - ${JSON.stringify(details)}` : '';
  console.log(`[FIRST-SESSION-PROMO] ${step}${detailsStr}`);
};

// Replace template tags with actual values
const replaceTemplateTags = (template: string, tags: Record<string, string>): string => {
  let result = template;
  for (const [tag, value] of Object.entries(tags)) {
    result = result.replace(new RegExp(tag.replace(/[{}]/g, '\\$&'), 'g'), value);
  }
  return result;
};

serve(async (req: Request): Promise<Response> => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }
  {
    const denied = await requireTrustedCaller(req, "first-session-promo");
    if (denied) return denied;
  }

  try {
    logStep("Function started");

    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    const { data: settings } = await supabase
      .from("system_settings")
      .select("first_session_promo_enabled")
      .eq("id", "global")
      .maybeSingle();
    if (settings?.first_session_promo_enabled === false) {
      return new Response(JSON.stringify({ success: true, disabled: true, processed: 0 }), {
        status: 200,
        headers: { "Content-Type": "application/json", ...corsHeaders },
      });
    }

    // Parse request body for options
    let options: RequestBody = {};
    try {
      const body = await req.text();
      if (body) {
        options = JSON.parse(body);
      }
    } catch {
      // No body or invalid JSON, use defaults
    }

    const threshold = options.threshold ?? 1;
    const force = options.force ?? false;
    const dryRun = options.dry_run ?? false;

    logStep("Options", { threshold, force, dryRun });

    // Fetch eligible users:
    // - No bookings (excluding cancelled)
    // - Marketing opt-out = false
    // - first_session_promo_sent IS NULL
    // - Created more than 24 hours ago
    // - Exclude bulk import batch (created on 2025-01-18 between 07:00 and 07:40 UTC)
    const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    
    // First get all potential users, then filter in code for bulk import
    // Read every page: a single query stops at 1,000 rows, which silently hid
    // most new sign-ups once the candidate list grew past that.
    const PROFILE_PAGE = 1000;
    const allEligibleUsers: Array<EligibleUser & { created_at: string }> = [];
    for (let from = 0; ; from += PROFILE_PAGE) {
      const { data, error: fetchError } = await supabase
        .from("profiles")
        .select("id, user_id, email, first_name, last_name, hour_credit_balance, created_at")
        .is("first_session_promo_sent", null)
        .eq("marketing_opt_out", false)
        .lt("created_at", twentyFourHoursAgo)
        .order("id")
        .range(from, from + PROFILE_PAGE - 1);
      if (fetchError) {
        throw new Error(`Failed to fetch profiles: ${fetchError.message}`);
      }
      allEligibleUsers.push(...(data ?? []));
      if (!data || data.length < PROFILE_PAGE) break;
    }

    // Filter out bulk import users (created 2026-01-18 between 07:00-08:00 UTC)
    const bulkImportStart = new Date("2026-01-18T07:00:00Z").getTime();
    const bulkImportEnd = new Date("2026-01-18T08:00:00Z").getTime();
    
    const eligibleUsers = (allEligibleUsers || []).filter(user => {
      const createdAt = new Date(user.created_at).getTime();
      // Exclude if created during bulk import window
      return createdAt < bulkImportStart || createdAt > bulkImportEnd;
    });

    logStep("After bulk import filter", { count: eligibleUsers.length });

    // Get all user_ids who have non-cancelled bookings (batch query)
    const userIds = eligibleUsers.map(u => u.user_id);
    
    // Paginated and fail-closed: an error or a truncated page must never make a
    // customer who has booked look eligible.
    const usersWithBookings = await fetchUsersWithBookings(supabase, userIds);

    // Filter to only users without bookings
    const { data: unsubs, error: unsubError } = await supabase
      .from("marketing_unsubscribes")
      .select("email")
      .range(0, 9999);
    if (unsubError) throw new Error(`Failed to check unsubscribes: ${unsubError.message}`);
    const unsubscribed = new Set((unsubs ?? []).map((u: { email: string }) => (u.email || "").toLowerCase()));

    const usersWithoutBookings: EligibleUser[] = eligibleUsers.filter(
      user => user.email && !usersWithBookings.has(user.user_id) && !unsubscribed.has(user.email.toLowerCase())
    );

    logStep("Users without bookings", { count: usersWithoutBookings.length });

    // Each send takes about a second, so cap a run well inside the function's
    // time limit; anyone left over is picked up by the next run.
    const MAX_PER_RUN = 60;
    const finalEligibleUsers = dryRun ? usersWithoutBookings : usersWithoutBookings.slice(0, MAX_PER_RUN);

    logStep("Final eligible users", { count: finalEligibleUsers.length });

    // Check threshold
    if (!force && finalEligibleUsers.length < threshold) {
      logStep("Below threshold, skipping", { eligible: finalEligibleUsers.length, threshold });
      return new Response(
        JSON.stringify({
          success: true,
          message: `Below threshold (${finalEligibleUsers.length}/${threshold}). No action taken.`,
          eligible_count: finalEligibleUsers.length,
          threshold,
          processed: 0,
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json", ...corsHeaders },
        }
      );
    }

    // Dry run - just return the list
    if (dryRun) {
      logStep("Dry run mode - returning eligible users");
      return new Response(
        JSON.stringify({
          success: true,
          dry_run: true,
          eligible_count: finalEligibleUsers.length,
          eligible_users: finalEligibleUsers.map(u => ({
            email: u.email,
            first_name: u.first_name,
            last_name: u.last_name,
          })),
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json", ...corsHeaders },
        }
      );
    }

    // Fetch email template - try marketing_templates first (editable in Marketing section),
    // then fall back to email_templates for backwards compatibility
    let template: { subject: string; html_content: string } | null = null;
    
    const { data: marketingTemplate, error: marketingError } = await supabase
      .from("marketing_templates")
      .select("subject, html_content")
      .eq("name", "First Session Free")
      .eq("is_active", true)
      .maybeSingle();

    if (marketingError) {
      logStep("Marketing template fetch error", { error: marketingError.message });
    }

    if (marketingTemplate) {
      template = marketingTemplate;
      logStep("Using marketing template");
    } else {
      // Fallback to email_templates
      const { data: emailTemplate, error: emailError } = await supabase
        .from("email_templates")
        .select("subject, html_content")
        .eq("template_key", "first_session_promo")
        .eq("is_active", true)
        .maybeSingle();

      if (emailError) {
        logStep("Email template fetch error", { error: emailError.message });
      }
      template = emailTemplate;
    }

    // Process users
    const results = {
      processed: 0,
      success: 0,
      failed: 0,
      errors: [] as string[],
    };

    const CREDIT_HOURS = 1;
    const BATCH_DELAY_MS = 600;

    for (let i = 0; i < finalEligibleUsers.length; i++) {
      const user = finalEligibleUsers[i];
      
      try {
        logStep(`Processing user ${i + 1}/${finalEligibleUsers.length}`, { email: user.email });

        // 1. Update hour_credit_balance and set promo timestamp
        const currentHourBalance = user.hour_credit_balance || 0;
        const newHourBalance = currentHourBalance + CREDIT_HOURS;
        const { error: updateError } = await supabase
          .from("profiles")
          .update({
            hour_credit_balance: newHourBalance,
            first_session_promo_sent: new Date().toISOString(),
          })
          .eq("id", user.id);

        if (updateError) {
          throw new Error(`Failed to update profile: ${updateError.message}`);
        }

        // 2. Log hour credit transaction for audit trail
        const { error: txError } = await supabase
          .from("hour_credit_transactions")
          .insert({
            user_id: user.user_id,
            amount: CREDIT_HOURS,
            balance_before: currentHourBalance,
            balance_after: newHourBalance,
            transaction_type: "promo_credit",
            description: "First Session Free - 1 hour credit",
          });

        if (txError) {
          logStep("Warning: Failed to log hour credit transaction", { email: user.email, error: txError.message });
        }

        // 2. Send email
        const templateTags: Record<string, string> = {
          '{first_name}': user.first_name || 'there',
          '{last_name}': user.last_name || '',
          '{email}': user.email || '',
        };

        let subject = template?.subject || "Your Free Hour is Waiting, {first_name}!";
        let htmlContent = template?.html_content || getDefaultTemplate();

        subject = replaceTemplateTags(subject, templateTags);
        htmlContent = replaceTemplateTags(htmlContent, templateTags);

        const emailResponse = await resend.emails.send({
          from: "Birdies Bayside <info@birdiesbayside.com.au>",
          to: [user.email],
          subject,
          html: htmlContent,
        });

        if (emailResponse.error) {
          logStep("Email send error", { email: user.email, error: emailResponse.error });
          results.errors.push(`Email failed for ${user.email}: ${emailResponse.error.message}`);
          results.failed++;
        } else {
          logStep("Email sent successfully", { email: user.email, emailId: emailResponse.data?.id });
          results.success++;
        }

        results.processed++;

        // Rate limiting delay
        if (i < finalEligibleUsers.length - 1) {
          await new Promise(resolve => setTimeout(resolve, BATCH_DELAY_MS));
        }
      } catch (error: unknown) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        logStep("Error processing user", { email: user.email, error: errorMessage });
        results.errors.push(`Failed for ${user.email}: ${errorMessage}`);
        results.failed++;
        results.processed++;
      }
    }

    logStep("Processing complete", results);

    return new Response(
      JSON.stringify({
        message: `Processed ${results.processed} users`,
        ...results,
        success: true,
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json", ...corsHeaders },
      }
    );
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logStep("ERROR", { message: errorMessage });
    return new Response(
      JSON.stringify({ success: false, error: errorMessage }),
      {
        status: 500,
        headers: { "Content-Type": "application/json", ...corsHeaders },
      }
    );
  }
});

function getDefaultTemplate(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Your Free Hour</title>
</head>
<body style="margin:0; padding:0; background-color:#FFF5E4;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#FFF5E4;">
    <tr>
      <td align="center" style="padding:24px 12px;">
        <table role="presentation" width="600" cellspacing="0" cellpadding="0" border="0" style="max-width:600px; width:100%;">
          <tr>
            <td align="center" style="background-color:#1F4C25; padding:18px; border-radius:16px 16px 0 0;">
              <img src="https://cdn.shopify.com/s/files/1/0758/7030/6550/files/NO-BG_BIRDIES-LOGOS_WORK-DOC_AMENDED-9.7.25-01.png?v=1761536603" width="140" alt="Birdies Bayside" style="display:block; width:140px; height:auto; border:0;" />
            </td>
          </tr>
          <tr>
            <td style="background-color:#FFF5E4; padding:26px 22px; border-left:1px solid rgba(31,76,37,0.12); border-right:1px solid rgba(31,76,37,0.12);">
              <h1 style="margin:0 0 14px; font-family:Arial, sans-serif; font-size:34px; line-height:1.1; color:#1F4C25; text-align:center;">A Gift From Us To You!</h1>
              <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:16px; line-height:1.6; color:#1F4C25; text-align:center;">
                Hi {first_name}, we noticed you haven't booked your first session yet. We'd love to see you at Birdies, so we've added credit to your account!
              </p>
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#1F4C25; border-radius:12px; margin:18px 0;">
                <tr>
                  <td style="padding:30px; text-align:center;">
                  <p style="margin:0 0 8px; font-family:Arial, sans-serif; font-size:14px; color:#FFF5E4; opacity:0.9;">Your Account Credit</p>
                    <p style="margin:0; font-family:Arial, sans-serif; font-size:52px; font-weight:bold; color:#EC622D;">1 HOUR</p>
                    <p style="margin:8px 0 0; font-family:Arial, sans-serif; font-size:14px; color:#FFF5E4; opacity:0.9;">Redeem at checkout for 1 hour free</p>
                  </td>
                </tr>
              </table>
              <p style="margin:18px 0; font-family:Arial, sans-serif; font-size:16px; line-height:1.6; color:#1F4C25; text-align:center;">
                This credit has been automatically added to your account and will be applied at checkout. No code needed!
              </p>
              <table role="presentation" align="center" cellpadding="0" cellspacing="0" border="0" style="margin:22px auto 0;">
                <tr>
                  <td bgcolor="#EC622D" style="border-radius:12px;">
                    <a href="https://hub.birdiesbayside.com.au/booking" style="display:inline-block; padding:14px 28px; font-family:Arial, sans-serif; font-size:18px; font-weight:bold; color:#FFFFFF; text-decoration:none;">Book Your Free Session</a>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="background-color:#1F4C25; padding:22px; border-radius:0 0 16px 16px;">
              <p style="margin:0; font-family:Arial, sans-serif; font-size:13px; color:#FFF5E4; text-align:center; opacity:0.85;">
                Birdies Bayside | <a href="mailto:info@birdiesbayside.com.au" style="color:#EC622D; text-decoration:none;">info@birdiesbayside.com.au</a>
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}
