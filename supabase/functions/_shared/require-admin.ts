// Caller check for functions that only staff (or the backend itself) may run.
// Functions deploy without gateway JWT checks, so this must run in code.
// deno-lint-ignore no-explicit-any
export async function isAdminOrService(req: Request, supabase: any): Promise<boolean> {
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return false;
  if (token === Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")) return true;
  const { data } = await supabase.auth.getUser(token);
  const uid = data?.user?.id;
  if (!uid) return false;
  const { data: isAdmin } = await supabase.rpc("has_role", { _user_id: uid, _role: "admin" });
  return isAdmin === true;
}

export function notAuthorised(corsHeaders: Record<string, string>): Response {
  return new Response(JSON.stringify({ error: "Not authorised" }), {
    status: 401,
    headers: { "Content-Type": "application/json", ...corsHeaders },
  });
}

// For functions run by scheduled jobs, other backend functions or staff.
// Returns a 401 response to send back, or null when the caller is trusted.
import { createClient } from "npm:@supabase/supabase-js@2.57.2";
import { authenticateCronRequest } from "./cron-auth.ts";

const guardCors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

export async function requireTrustedCaller(req: Request, name: string): Promise<Response | null> {
  if (authenticateCronRequest(req) === null) return null;
  const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  if (await isAdminOrService(req, supabase)) return null;
  console.warn(`[CALLER-GUARD] Refused untrusted call to ${name}`);
  return notAuthorised(guardCors);
}
