import { supabase } from "./supabase";

const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL;
const SUPABASE_ANON_KEY = import.meta.env.VITE_SUPABASE_ANON_KEY;

/**
 * Calls the ai-exercise-enrichment edge function to classify a custom exercise.
 * Sends the signed-in user's token — the function rejects anonymous callers.
 * Returns { muscles, equipment, tags, movement, defaultUnit } or throws.
 */
export async function enrichExercise(name) {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session?.access_token) throw new Error("Enrichment requires a signed-in session");

  const res = await fetch(
    `${SUPABASE_URL}/functions/v1/ai-exercise-enrichment`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${session.access_token}`,
        apikey: SUPABASE_ANON_KEY,
      },
      body: JSON.stringify({ name }),
    }
  );

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    console.error("Enrichment HTTP error:", res.status, text);
    throw new Error(`Enrichment failed (${res.status})`);
  }

  const data = await res.json();

  if (data.error) {
    console.error("Enrichment API error:", data.error);
    throw new Error(data.error);
  }

  return {
    muscles: data.muscles || { primary: [] },
    equipment: data.equipment || [],
    tags: data.tags || [],
    movement: data.movement || "push",
    defaultUnit: data.defaultUnit || "reps",
  };
}
