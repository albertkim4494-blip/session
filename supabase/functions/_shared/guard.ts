import { createClient } from "jsr:@supabase/supabase-js@2";

// Shared gate for every function that spends a paid API key.
//
// These functions are deployed with --no-verify-jwt, so the Supabase gateway
// checks nothing. Without this gate anyone holding the public function URL can
// run up the OpenAI / ExerciseDB bill. The gate:
//   1. requires a signed-in user's JWT (the public anon key is rejected),
//   2. bounds the request body size (the body is interpolated into prompts),
//   3. enforces a per-user daily call cap (public.bump_ai_usage).

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

function deny(status: number, error: string): Response {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

export type GuardResult =
  // deno-lint-ignore no-explicit-any
  | { ok: true; userId: string; body: any }
  | { ok: false; response: Response };

export async function guard(
  req: Request,
  opts: { fn: string; dailyLimit: number; maxBodyBytes: number },
): Promise<GuardResult> {
  if (req.method !== "POST") return { ok: false, response: deny(405, "Method not allowed") };

  const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
  const SERVICE_ROLE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const ANON = Deno.env.get("SUPABASE_ANON_KEY");
  if (!SUPABASE_URL || !SERVICE_ROLE || !ANON) {
    return { ok: false, response: deny(500, "Server not configured") };
  }

  // 1. Caller must be a signed-in user.
  const authHeader = req.headers.get("Authorization") || "";
  const token = authHeader.replace(/^Bearer\s+/i, "").trim();
  if (!token || token === ANON) return { ok: false, response: deny(401, "Sign in required") };

  let userId: string;
  try {
    const authClient = createClient(SUPABASE_URL, ANON, { auth: { persistSession: false } });
    const { data, error } = await authClient.auth.getUser(token);
    if (error || !data?.user) return { ok: false, response: deny(401, "Invalid session") };
    userId = data.user.id;
  } catch (_e) {
    return { ok: false, response: deny(401, "Invalid session") };
  }

  // 2. Bounded body.
  const declared = Number(req.headers.get("content-length") || 0);
  if (declared > opts.maxBodyBytes) return { ok: false, response: deny(413, "Request too large") };
  let raw: string;
  try {
    raw = await req.text();
  } catch (_e) {
    return { ok: false, response: deny(400, "Could not read request body") };
  }
  if (new TextEncoder().encode(raw).length > opts.maxBodyBytes) {
    return { ok: false, response: deny(413, "Request too large") };
  }
  // deno-lint-ignore no-explicit-any
  let body: any;
  try {
    body = JSON.parse(raw);
  } catch (_e) {
    return { ok: false, response: deny(400, "Body must be JSON") };
  }
  if (!body || typeof body !== "object") return { ok: false, response: deny(400, "Body must be a JSON object") };

  // 3. Per-user daily cap. If the counter itself is unavailable we let the call
  // through (the user is still authenticated) rather than take the feature down.
  try {
    const admin = createClient(SUPABASE_URL, SERVICE_ROLE, { auth: { persistSession: false } });
    const { data: allowed, error } = await admin.rpc("bump_ai_usage", {
      p_user: userId,
      p_fn: opts.fn,
      p_limit: opts.dailyLimit,
    });
    if (error) {
      console.error(JSON.stringify({ event: "usage_counter_error", fn: opts.fn, message: error.message }));
    } else if (allowed === false) {
      return { ok: false, response: deny(429, "Daily limit reached. Try again tomorrow.") };
    }
  } catch (e) {
    console.error(JSON.stringify({ event: "usage_counter_error", fn: opts.fn, message: (e as Error).message }));
  }

  return { ok: true, userId, body };
}
