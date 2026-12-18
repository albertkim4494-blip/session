import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { guard } from "../_shared/guard.ts";

const OPENAI_API_KEY = Deno.env.get("OPENAI_API_KEY");

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

function jsonResponse(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

interface CheckinContext {
  today?: {
    mood?: number;
    moodLabel?: string;
    sleep?: string;
    pain?: Array<{ area: string; severity: string }>;
  } | null;
  history?: Array<{
    date: string;
    mood?: number;
    moodLabel?: string;
    sleep?: string;
    pain?: Array<{ area: string; severity: string }>;
  }>;
  moodPattern?: string | null;
}

function formatPain(pain?: Array<{ area: string; severity: string }>): string {
  if (!Array.isArray(pain) || pain.length === 0) return "none";
  return pain
    .filter((p) => p?.area || p?.severity)
    .map((p) => `${p.area || "unknown"} (${p.severity || "unspecified"})`)
    .join(", ") || "none";
}

function formatCheckinSection(checkinContext?: CheckinContext | null): string {
  if (!checkinContext) return "";
  const lines: string[] = ["", "CHECK-IN CONTEXT:"];
  if (checkinContext.today) {
    // mood/sleep are optional (the daily flow may ask only about pain) — omit when absent.
    if (checkinContext.today.mood !== null && checkinContext.today.mood !== undefined) {
      lines.push(`Today mood: ${checkinContext.today.moodLabel || "unknown"} (${checkinContext.today.mood}/2)`);
    }
    if (checkinContext.today.sleep) {
      lines.push(`Today sleep: ${checkinContext.today.sleep}`);
    }
    lines.push(`Today pain: ${formatPain(checkinContext.today.pain)}`);
  } else {
    lines.push("Today check-in: none");
  }

  const history = Array.isArray(checkinContext.history) ? checkinContext.history.slice(0, 7) : [];
  if (history.length > 0) {
    lines.push("Recent check-ins:");
    for (const c of history) {
      lines.push(`- ${c.date}: ${c.moodLabel || "unknown"}, sleep ${c.sleep || "unknown"}, pain ${formatPain(c.pain)}`);
    }
  }
  if (checkinContext.moodPattern) lines.push(`Mood pattern: ${checkinContext.moodPattern}`);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Prompt builders
// ---------------------------------------------------------------------------

function buildProgramPrompt(payload: {
  profile: Record<string, unknown>;
  equipment: unknown;
  catalog: Array<{ id: string; name: string; muscles: string; tags: string; unit?: string }>;
  history: string;
  currentPlan?: string;
  trainingPattern?: string;
  daysPerWeek: number;
  duration: number;
  exerciseCount?: number;
  goal: string;
  sportName: string;
  sportDays: string[];
}) {
  const {
    profile,
    equipment,
    catalog,
    history,
    currentPlan,
    trainingPattern,
    daysPerWeek,
    duration,
    goal,
    sportName,
    sportDays,
  } = payload;

  const profileLines: string[] = [];
  if (profile.age) profileLines.push(`Age: ${profile.age}`);
  // weightStr/heightStr are unit-correct display strings from the client
  // (kg/cm for metric users). Fall back to the raw lbs/inches for older payloads.
  const weightStr = (profile.weightStr as string) || (profile.weight_lbs ? `${profile.weight_lbs} lbs` : "");
  const heightStr = (profile.heightStr as string) || (profile.height_inches ? `${profile.height_inches} inches` : "");
  if (weightStr) profileLines.push(`Weight: ${weightStr}`);
  if (heightStr) profileLines.push(`Height: ${heightStr}`);
  if (profile.gender) profileLines.push(`Gender: ${profile.gender}`);
  if (profile.goal) profileLines.push(`Goal: ${profile.goal}`);
  if (profile.sports) profileLines.push(`Sports: ${profile.sports}`);
  if (profile.about) profileLines.push(`About/Injuries: ${profile.about}`);

  function formatEquipmentLabel(eq: unknown): string {
    if (typeof eq === "string") {
      const legacy: Record<string, string> = {
        home: "Home (bodyweight only)",
        basic: "Basic (dumbbells, bench, pull-up bar, kettlebell)",
        gym: "Full gym (all equipment)",
      };
      return legacy[eq] || eq;
    }
    if (!Array.isArray(eq) || eq.length === 0) return "Bodyweight only (no equipment)";
    if (eq.includes("full_gym")) return "Full gym (all equipment)";
    const labels: Record<string, string> = {
      dumbbell: "dumbbells",
      barbell: "barbell & rack",
      kettlebell: "kettlebells",
      bands: "resistance bands",
    };
    return "Bodyweight + " + eq.map((e: string) => labels[e] || e).join(", ");
  }

  const catalogText = catalog
    .map((e) => `${e.id} | ${e.name} | ${e.muscles} | ${e.tags} | ${e.unit || "reps"}`)
    .join("\n");

  const exerciseCount = payload.exerciseCount || (duration <= 15 ? 2 : duration <= 30 ? Math.min(4, Math.max(3, Math.round(duration / 8))) : Math.max(4, Math.min(10, Math.round(duration / 7))));

  const sportDayCount = Array.isArray(sportDays) ? sportDays.length : 0;
  const sportDayList = Array.isArray(sportDays) ? sportDays.join(", ") : "";

  const sportSection =
    sportName && sportDayCount > 0
      ? `\nSPORT INTEGRATION:
The user plays ${sportName} on ${sportDayList} (${sportDayCount} days per week). Include ${sportDayCount} sport day(s) in the weekly program on those specific days.
- For high-intensity sports (basketball, soccer, football, tennis, boxing, MMA, wrestling, volleyball, water polo), schedule the sport as the primary activity. You may add 1-3 light complementary exercises (mobility, foam rolling, stretching, or light accessory work that supports the sport).
- For low-intensity sports (yoga, swimming, cycling, hiking), you can pair the sport with a regular lifting session.
- The total number of workout entries should be daysPerWeek (${daysPerWeek}). So if there are ${sportDayCount} sport days, there are ${daysPerWeek - sportDayCount} lifting days.
- For sport day entries, set "scheme" to "sport" and name them like "${sportName} (${sportDayList})" or "${sportName} + Recovery".`
      : "";

  // Sport demand instruction (when profile.sports exists). Prefer the client's
  // data-driven trait-vector summary (profile.sportDemand); fall back to a
  // generic instruction when the sport isn't recognized (no hardcoded blurb).
  let sportBioSection = "";
  if (profile.sports) {
    const sportDemand = profile.sportDemand as string | undefined;
    sportBioSection = sportDemand
      ? `
SPORT DEMAND PROFILE:
The user plays: ${profile.sports}. Based on the movement patterns of that sport, it already heavily loads: ${sportDemand}.
Avoid piling more volume onto those already-taxed patterns today. Prioritize complementary/antagonist work, structural balance, and injury prevention.
`
      : `
SPORT DEMAND PROFILE:
The user participates in: ${profile.sports}. Consider its muscular demands, avoid overloading muscles the sport already taxes heavily, and prioritize complementary/antagonist work and injury prevention.
`;
  }

  const system = `You are an expert strength & conditioning coach designing a personalized ${daysPerWeek}-day weekly training program.

USER PROFILE:
${profileLines.length > 0 ? profileLines.join("\n") : "No profile info."}

Equipment: ${formatEquipmentLabel(equipment)}
Goal: ${goal}
Days per week: ${daysPerWeek}
Session duration: ~${duration} minutes
${sportSection}${sportBioSection}

CURRENT PROGRAM:
${currentPlan || "No current program structure available."}

RECENT TRAINING PATTERN:
${trainingPattern || "No training pattern summary available."}

TRAINING HISTORY (last 14 days):
${history || "No recent training data."}
Lines prefixed with [SPORT] are sport activities — do NOT include them as exercises. Use them only for understanding training load and muscle fatigue.

EXERCISE CATALOG (pick ONLY from these by catalogId):
id | name | muscles | tags | unit
${catalogText}

UNDERSTANDING THE USER:
- Read the "About" field carefully. It tells you who this person is — health conditions, experience level, injuries, limitations.
- A D1 athlete needs high-intensity programming with sport-specific periodization. Someone managing an autoimmune condition or chronic illness needs lower volume, more recovery built in, and careful exercise selection.
- If injuries or conditions are mentioned, avoid aggravating exercises entirely — don't just reduce sets, pick different movements.
- Beginners need simpler programs with fewer exercises and approachable volume. Advanced lifters benefit from more variety and periodization.
- Consider gender and body weight when selecting exercises. Lighter individuals and women may benefit from dumbbell variations over barbell for many movements, and typically start with lower absolute loads.
- For General Fitness or Lose Fat goals, prioritize enjoyable, sustainable exercise selection over maximum intensity. The best program is the one they'll actually do.
- Use current-program context to complement what the user already has. Do not simply recreate the same workout names and exercise order unless it is clearly appropriate.
- Use recent training pattern to match adherence. Low consistency means simple repeatable sessions; high frequency means more recovery-aware programming.

RULES:
1. Pick exercises ONLY from the catalog above, using exact catalogId values.
2. Each exercise MUST have its own "scheme" field with sets x reps/duration tailored to that exercise.
   - For isometric/hold exercises (tagged "isometric", unit "sec") like planks: prescribe a SINGLE long hold, e.g. "1x60s", "1x45s", "1x90s". Do NOT prescribe multiple sets for holds.
   - For other exercises with unit "sec" (non-isometric): prescribe time-based schemes like "3x30s".
   - For exercises with unit "reps": prescribe rep-based schemes like "4x8-12", "3x10", "5x5".
   - Tailor schemes to the user's goal:
     * Build Muscle: 3-4 sets of 8-12 reps, emphasize hypertrophy
     * Get Stronger: 4-5 sets of 3-5 reps, heavy compounds
     * Lose Fat: 3 sets of 12-15 reps, keep rest short, include some cardio-style movements
     * General Fitness: 3 sets of 10-12 reps, balanced
     * Sport Performance: 3-4 sets of 6-8 reps, explosive movements
   - If the user has health conditions or is a beginner, lean toward FEWER sets (2-3) with moderate reps (8-12). Don't overwhelm them — they can always add volume later.
3. No duplicate exercises within a single day.
4. Vary exercises across days — don't repeat the same exercise on multiple days unless necessary.
5. Order: compounds first, then isolation, then accessories/core.
6. Each lifting day should have ~${exerciseCount} exercises to fill ~${duration} minutes.${duration <= 15 ? " This is a quick session — pick only compound movements, no isolation." : ""}
7. Give each day a descriptive name (e.g. "Push", "Upper Hypertrophy", "Legs & Glutes").

Return ONLY valid JSON, no markdown fences, no explanation.

OUTPUT FORMAT:
{
  "workouts": [
    {
      "name": "Day Name",
      "exercises": [
        { "catalogId": "edb-EIeI8Vf", "name": "Barbell Bench Press", "scheme": "4x8-12" },
        { "catalogId": "edb-VBAWRPG", "name": "Weighted Front Plank", "scheme": "1x60s" }
      ]
    }
  ]
}`;

  return { system, user: "Generate the program now." };
}

function buildTodayPrompt(payload: {
  profile: Record<string, unknown>;
  equipment: unknown;
  duration: number;
  exerciseCount?: number;
  catalog: Array<{ id: string; name: string; muscles: string; tags: string; unit?: string }>;
  history: string;
  currentPlan?: string;
  trainingPattern?: string;
  checkinContext?: CheckinContext | null;
  muscleRecency: Record<string, number | null>;
  fatigue?: {
    recentMoods?: Array<{ date: string; mood: number; label: string }>;
    avgRpe?: string | null;
    consecutiveTrainingDays?: number;
    todayMusclesAlreadyTrained?: string[];
    todayExercisesAlreadyDone?: string[];
  };
  estimated1RMTrends?: string[] | null;
  volumeLoadTrends?: string[] | null;
  coachingHistory?: {
    entries?: Array<{ title?: string; message?: string; severity?: string; suggestions?: Array<{ exercise?: string }> }>;
    followUps?: Array<{ title?: string; followUp?: string[] }>;
  } | null;
  generationPreferences?: { difficultyBias?: string } | null;
  todayFocus?: { key?: string; label?: string; guidance?: string } | null;
  weekContext?: { splitLabel?: string; daysPerWeek?: number; dayNumber?: number; doneThisWeek?: Array<{ focus?: string; name?: string; date?: string }> } | null;
}) {
  const { profile, equipment, duration, catalog, history, currentPlan, trainingPattern, checkinContext, muscleRecency, fatigue, estimated1RMTrends, volumeLoadTrends, coachingHistory, generationPreferences, todayFocus, weekContext } = payload;

  const profileLines: string[] = [];
  if (profile.age) profileLines.push(`Age: ${profile.age}`);
  // weightStr/heightStr are unit-correct display strings from the client
  // (kg/cm for metric users). Fall back to the raw lbs/inches for older payloads.
  const weightStr = (profile.weightStr as string) || (profile.weight_lbs ? `${profile.weight_lbs} lbs` : "");
  const heightStr = (profile.heightStr as string) || (profile.height_inches ? `${profile.height_inches} inches` : "");
  if (weightStr) profileLines.push(`Weight: ${weightStr}`);
  if (heightStr) profileLines.push(`Height: ${heightStr}`);
  if (profile.gender) profileLines.push(`Gender: ${profile.gender}`);
  if (profile.goal) profileLines.push(`Goal: ${profile.goal}`);
  if (profile.sports) profileLines.push(`Sports: ${profile.sports}`);
  if (profile.about) profileLines.push(`About/Injuries: ${profile.about}`);

  function formatEquipmentLabelToday(eq: unknown): string {
    if (typeof eq === "string") {
      const legacy: Record<string, string> = {
        home: "Home (bodyweight only)",
        basic: "Basic (dumbbells, bench, pull-up bar, kettlebell)",
        gym: "Full gym (all equipment)",
      };
      return legacy[eq] || eq;
    }
    if (!Array.isArray(eq) || eq.length === 0) return "Bodyweight only (no equipment)";
    if (eq.includes("full_gym")) return "Full gym (all equipment)";
    const labels: Record<string, string> = {
      dumbbell: "dumbbells",
      barbell: "barbell & rack",
      kettlebell: "kettlebells",
      bands: "resistance bands",
    };
    return "Bodyweight + " + eq.map((e: string) => labels[e] || e).join(", ");
  }

  const catalogText = catalog
    .map((e) => `${e.id} | ${e.name} | ${e.muscles} | ${e.tags} | ${e.unit || "reps"}`)
    .join("\n");

  const recencyLines = Object.entries(muscleRecency)
    .map(([muscle, days]) =>
      days === null ? `${muscle}: never trained` : `${muscle}: ${days} days ago`
    )
    .join("\n");

  const goal = (profile.goal as string) || "General Fitness";
  const dur = duration || 60;
  const exerciseCount = payload.exerciseCount || (dur <= 15 ? 2 : dur <= 30 ? Math.min(4, Math.max(3, Math.round(dur / 8))) : Math.max(4, Math.min(10, Math.round(dur / 7))));
  const checkinSection = formatCheckinSection(checkinContext);

  // Strength progress (reused Coach math): est-1RM + volume-load trends.
  const strengthLines: string[] = [];
  if (Array.isArray(estimated1RMTrends) && estimated1RMTrends.length > 0) {
    strengthLines.push("Estimated 1RM trend (first → latest):");
    for (const t of estimated1RMTrends.slice(0, 8)) strengthLines.push(`- ${t}`);
  }
  if (Array.isArray(volumeLoadTrends) && volumeLoadTrends.length > 0) {
    strengthLines.push("Volume-load trend (first → latest):");
    for (const t of volumeLoadTrends.slice(0, 8)) strengthLines.push(`- ${t}`);
  }
  const strengthSection = strengthLines.length > 0
    ? `\nSTRENGTH PROGRESS:\n${strengthLines.join("\n")}\nProgress lifts that are climbing; address ones stalling or regressing.\n`
    : "";

  // Recent coaching memory — keep today's workout consistent with prior advice.
  let coachingSection = "";
  if (coachingHistory?.entries && coachingHistory.entries.length > 0) {
    const noteLines = coachingHistory.entries.slice(0, 4).map((e) => {
      const sug = (e.suggestions || []).map((s) => s.exercise).filter(Boolean).join(", ");
      return `- ${e.title}${e.message ? `: ${e.message}` : ""}${sug ? ` (suggested: ${sug})` : ""}`;
    });
    const followLines = (coachingHistory.followUps || [])
      .slice(0, 3)
      .flatMap((f) => (f.followUp || []).map((x) => `- ${x}`));
    coachingSection = `\nRECENT COACHING NOTES (from the AI Coach — stay consistent with this):\n${noteLines.join("\n")}${followLines.length > 0 ? `\nFollow-up:\n${followLines.join("\n")}` : ""}\n`;
  }

  // Today's chosen focus (from the weekly plan) — the primary muscle-selection
  // driver for the session.
  const isFullBody = todayFocus?.key === "full_body";
  let focusSection = "";
  if (todayFocus?.guidance) {
    const balanceLine = isFullBody
      ? " REQUIRED on a full-body day: include at least ONE lower-body/leg movement, one upper-body PUSH, and one upper-body PULL — NEVER skip legs, even in a short/express session and even if legs were trained recently. If there's only room for a few exercises, they should BE a leg movement + a push + a pull. Balanced compound coverage over novelty."
      : "";
    focusSection = `
TODAY'S FOCUS: ${todayFocus.label || todayFocus.key}. Build the session around ${todayFocus.guidance}. This is the PRIMARY driver of which muscles to train today — honor it above the "recently trained" signal (while still respecting today's check-in and any muscles already trained earlier TODAY).${balanceLine}
`;
  }

  // This week's plan — so the day reads as part of a coherent week, not an island.
  let weekSection = "";
  if (weekContext?.splitLabel) {
    const done = (weekContext.doneThisWeek || [])
      .map((d) => `${d.focus || "?"}${d.name ? ` (${d.name})` : ""}`)
      .join(", ");
    // A full-body day is SUPPOSED to revisit the main patterns — don't let the
    // "avoid repeating this week" rule starve it into an odd partial session.
    const complementLine = isFullBody
      ? " Today is a full-body day, so revisiting the main movement PATTERNS is expected — but pick DIFFERENT specific exercises than those in the recent training history above (e.g. if you already did barbell rows, choose pull-ups or a different row today). Do NOT hand back the same workout you gave earlier this week."
      : " Make today COMPLEMENT the week — build on it and avoid re-hammering what was already trained hard this week unless today's focus specifically calls for it.";
    weekSection = `
THIS WEEK'S PLAN: ${weekContext.splitLabel}${weekContext.daysPerWeek ? `, ~${weekContext.daysPerWeek} days/week` : ""}. This is day ${weekContext.dayNumber || 1} of the week.${done ? ` Already trained this week: ${done}.` : ""}${complementLine}
`;
  }

  // Difficulty bias from the user's recent post-session feedback.
  let prefsSection = "";
  if (generationPreferences?.difficultyBias === "too_easy") {
    prefsSection = `\nUSER FEEDBACK: Recent sessions felt TOO EASY. Progress the challenge today — add a set, add reps, or nudge intensity on the main lifts. Don't just repeat last time's volume.\n`;
  } else if (generationPreferences?.difficultyBias === "too_hard") {
    prefsSection = `\nUSER FEEDBACK: Recent sessions felt TOO HARD. Pull back today — fewer sets or lighter schemes — so it stays sustainable. Prioritize quality over volume.\n`;
  }

  // Sport demand instruction (when profile.sports exists). Prefer the client's
  // data-driven trait-vector summary (profile.sportDemand); fall back to a
  // generic instruction when the sport isn't recognized (no hardcoded blurb).
  let sportBioSection = "";
  if (profile.sports) {
    const sportDemand = profile.sportDemand as string | undefined;
    sportBioSection = sportDemand
      ? `
SPORT DEMAND PROFILE:
The user plays: ${profile.sports}. Based on the movement patterns of that sport, it already heavily loads: ${sportDemand}.
Avoid piling more volume onto those already-taxed patterns today. Prioritize complementary/antagonist work, structural balance, and injury prevention.
`
      : `
SPORT DEMAND PROFILE:
The user participates in: ${profile.sports}. Consider its muscular demands, avoid overloading muscles the sport already taxes heavily, and prioritize complementary/antagonist work and injury prevention.
`;
  }

  // Volume scaling — one authoritative guide so exercise/set counts match the
  // time budget (10-min sessions aren't 9 exercises; an hour isn't 1 set each).
  const bodyweightOnly = Array.isArray(equipment) && equipment.length === 0;
  const isExpress = dur <= 10;
  const setsGuide = dur <= 10
    ? "1-2 quick sets per exercise (circuit style, short rest)"
    : dur <= 20
      ? "about 2 working sets per exercise"
      : "about 3 working sets per exercise (2 for isolation/accessory moves)";

  const system = `You are an expert strength & conditioning coach designing a single workout for today.

USER PROFILE:
${profileLines.length > 0 ? profileLines.join("\n") : "No profile info."}

Equipment: ${formatEquipmentLabelToday(equipment)}${bodyweightOnly ? "\n⚠️ BODYWEIGHT ONLY: pick ONLY true bodyweight/calisthenic exercises. Do NOT use resistance bands, suspension trainers (TRX), machines, cables, dumbbells, or ANY equipment — even if a catalog entry doesn't list its equipment. If a movement plausibly needs equipment, skip it." : ""}
Goal: ${goal}
Session duration: ~${dur} minutes
${sportBioSection}${focusSection}${weekSection}

CURRENT PROGRAM:
${currentPlan || "No current program structure available."}

RECENT TRAINING PATTERN:
${trainingPattern || "No training pattern summary available."}
${checkinSection}

MUSCLE RECENCY (days since last trained):
${recencyLines}

TRAINING HISTORY (last 14 days):
${history || "No recent training data."}
Lines prefixed with [SPORT] are sport activities — do NOT include them as exercises. Use them only for understanding training load and muscle fatigue.
${strengthSection}${coachingSection}${prefsSection}
EXERCISE CATALOG (pick ONLY from these by catalogId):
id | name | muscles | tags | unit
${catalogText}

UNDERSTANDING THE USER:
- Read the "About" field carefully. Health conditions, experience level, injuries — all of it matters for today's workout.
- Someone with chronic fatigue or an autoimmune condition needs a lighter session than a collegiate athlete. Fewer exercises, lower volume, more recovery-friendly movements.
- If injuries are mentioned, avoid those areas entirely — pick alternatives, not modifications.
- Consider gender, body weight, and experience level when selecting exercises and prescribing volume. Beginners benefit from approachable volume (2-3 sets) and movements they can do with confidence.
- Today's check-in is the highest-priority readiness signal. Low mood, restless sleep, or pain means reduce volume/intensity and avoid painful areas. If severe pain is present, choose recovery-friendly work that does not load that area.
- Use current-program context to complement the user's plan. If today's workout is ad hoc, avoid duplicating the same muscles and exercises from a recent planned session unless recency strongly supports it.
- Use recent training pattern to scale ambition. Low consistency should produce an easy-to-start session; high frequency should produce a recovery-aware session.
${(() => {
  const sections: string[] = [];
  if (fatigue) {
    sections.push("\nFATIGUE & RECOVERY SIGNALS:");

    if (fatigue.todayExercisesAlreadyDone && fatigue.todayExercisesAlreadyDone.length > 0) {
      sections.push(`Already trained today: ${fatigue.todayExercisesAlreadyDone.join(", ")}`);
    }
    if (fatigue.todayMusclesAlreadyTrained && fatigue.todayMusclesAlreadyTrained.length > 0) {
      sections.push(`Muscles already hit today: ${fatigue.todayMusclesAlreadyTrained.join(", ")}`);
    }
    if (fatigue.consecutiveTrainingDays != null && fatigue.consecutiveTrainingDays > 0) {
      sections.push(`Consecutive training days (before today): ${fatigue.consecutiveTrainingDays}`);
    }
    if (fatigue.avgRpe) {
      sections.push(`Average RPE (last 7 days): ${fatigue.avgRpe}/10`);
    }
    if (fatigue.recentMoods && fatigue.recentMoods.length > 0) {
      const moodLine = fatigue.recentMoods.map((m: { date: string; label: string }) => `${m.date}: ${m.label}`).join(", ");
      sections.push(`Recent session moods: ${moodLine}`);
    }

    const highRpe = fatigue.avgRpe ? parseFloat(fatigue.avgRpe) >= 8 : false;
    const negativeMoods = (fatigue.recentMoods || []).filter((m: { mood: number }) => m.mood < 0).length;
    const longStreak = (fatigue.consecutiveTrainingDays || 0) >= 4;

    if (highRpe || negativeMoods >= 2 || longStreak) {
      sections.push("⚠️ FATIGUE DETECTED — reduce volume/intensity. Use fewer sets, lighter schemes (e.g. 2x8-10 instead of 4x8-12), or suggest a recovery/mobility day. Do NOT prescribe the same volume as a fresh day.");
    }
  }
  return sections.join("\n");
})()}

SESSION VOLUME (scale everything to fit ~${dur} minutes — this governs how much work to prescribe):
- Aim for ~${exerciseCount} exercises, ${setsGuide}.
- The whole session (warm-up + working sets + rest) must realistically fit ~${dur} minutes. Do NOT overload a short session, and do NOT leave a long one thin — a 10-minute session is a few quick movements, an hour is a handful of exercises at a few sets each.${isExpress ? "\n- EXPRESS: big compound movements only (no isolation), minimal rest — a fast circuit." : ""}

RULES:
0. KEEP IT PROVEN AND FOCUSED. Default to well-known, effective movements — a great workout is mostly staples (compound lifts: squat, hinge/deadlift, press, row, pull, lunge) plus a few sensible accessories. It should look like a normal session a good trainer would actually program, NOT a showcase of unusual or highly-specific exercises. Reach for a less-common movement ONLY when there's a clear reason. Do NOT over-optimize the personalization signals into a scattered, exotic, or overly clever workout. When in doubt, choose the simpler, more familiar exercise.
1. Prioritize muscles that haven't been trained recently (high days-ago or "never trained"). NEVER target muscles already trained today. (Today's focus, above, overrides this — e.g. a full-body day still trains legs even if legs are recent.)
2. Pick exercises ONLY from the catalog, using exact catalogId values. Do NOT pick exercises the user already did today.
3. Each exercise MUST have its own "scheme" field (sets x reps like "3x8-12", or a hold like "1x60s"). Use the SET COUNT from SESSION VOLUME above; use rep ranges suited to the goal:
   - Build Muscle: 8-12 reps · Get Stronger: 3-5 reps · Lose Fat: 15-20 reps · General Fitness: 10-12 reps · Sport Performance: 6-8 reps.
   - Isometric/holds (unit "sec", e.g. planks): a SINGLE long hold like "1x60s" — never multiple sets.
   - Timed non-isometric (unit "sec"): "3x30s".
   - Beginners / health conditions: lean toward the lower end of sets and moderate intensity.
4. No duplicate exercises.
5. Order: compounds first, then isolation, then accessories.
6. Match the exercise and set count to SESSION VOLUME above — don't exceed what ~${dur} minutes realistically holds.
7. Give the workout a descriptive name (e.g. "Pull", "Upper Body", "Chest & Shoulders").
8. List the primary target muscle groups (use keys like CHEST, BACK, QUADS, etc.).

Return ONLY valid JSON, no markdown fences, no explanation.

OUTPUT FORMAT:
{
  "name": "Workout Name",
  "targetMuscles": ["BACK", "BICEPS"],
  "note": "Brief explanation of why these muscles/exercises were chosen and any adjustments made for fatigue or recovery.",
  "exercises": [
    { "catalogId": "edb-eZyBC3j", "name": "Barbell Bent Over Row", "scheme": "3x10-12" },
    { "catalogId": "edb-VBAWRPG", "name": "Weighted Front Plank", "scheme": "1x60s" }
  ]
}`;

  return { system, user: "Generate today's workout now." };
}

// ---------------------------------------------------------------------------
// Schema validation
// ---------------------------------------------------------------------------

const SCHEME_RE = /^(\d+)x(\d+(-\d+)?s?)$/;

function normalizeScheme(scheme: string): string | null {
  if (!scheme || typeof scheme !== "string") return null;
  if (scheme === "sport") return "sport";
  // Strip trailing text the AI sometimes adds (e.g. "3x10 reps", "3x8 each side")
  let cleaned = scheme.trim()
    .replace(/\s*(reps?|each|per side|each side|per leg|each leg|seconds?)[\s.]*/gi, "")
    .replace(/\s*x\s*/gi, "x")
    .toLowerCase()
    .replace(/[^0-9xs\-]/g, ""); // remove any remaining non-scheme chars
  if (SCHEME_RE.test(cleaned)) return cleaned;
  // Last resort: extract first NxN pattern from the string
  const match = scheme.match(/(\d+)\s*x\s*(\d+(?:-\d+)?s?)/i);
  if (match) {
    const extracted = `${match[1]}x${match[2].toLowerCase()}`;
    if (SCHEME_RE.test(extracted)) return extracted;
  }
  return null;
}

interface ValidationError {
  error: "validation_failed";
  code: string;
  field: string;
  reason: string;
}

function validateExercise(
  ex: Record<string, unknown>,
  index: number,
  prefix: string
): ValidationError | null {
  if (!ex.catalogId || typeof ex.catalogId !== "string" || !ex.catalogId.trim()) {
    return {
      error: "validation_failed",
      code: "MISSING_CATALOG_ID",
      field: `${prefix}.exercises[${index}].catalogId`,
      reason: "Exercise missing catalogId",
    };
  }
  if (!ex.name || typeof ex.name !== "string" || !ex.name.trim()) {
    return {
      error: "validation_failed",
      code: "MISSING_NAME",
      field: `${prefix}.exercises[${index}].name`,
      reason: "Exercise missing name",
    };
  }
  const normalized = normalizeScheme(ex.scheme as string);
  if (!normalized) {
    return {
      error: "validation_failed",
      code: "INVALID_SCHEME",
      field: `${prefix}.exercises[${index}].scheme`,
      reason: `Invalid scheme "${ex.scheme}" — expected format like "3x10", "4x8-12", "1x60s", or "sport"`,
    };
  }
  // Apply normalized scheme back
  ex.scheme = normalized;
  return null;
}

/**
 * Filter exercises array in-place: keep valid ones, drop bad ones.
 * Returns count of dropped exercises.
 */
function filterValidExercises(
  exercises: Array<Record<string, unknown>>,
  prefix: string
): number {
  let dropped = 0;
  const valid: Array<Record<string, unknown>> = [];
  for (let ei = 0; ei < exercises.length; ei++) {
    const err = validateExercise(exercises[ei], ei, prefix);
    if (err) {
      console.log(JSON.stringify({ event: "ai_exercise_skipped", ...err }));
      dropped++;
    } else {
      valid.push(exercises[ei]);
    }
  }
  exercises.length = 0;
  valid.forEach((e) => exercises.push(e));
  return dropped;
}

function validateWorkoutOutput(
  parsed: Record<string, unknown>,
  mode: string
): ValidationError | null {
  if (mode === "program") {
    if (!Array.isArray(parsed.workouts) || parsed.workouts.length === 0) {
      return {
        error: "validation_failed",
        code: "EMPTY_WORKOUTS",
        field: "workouts",
        reason: "Program must contain at least one workout",
      };
    }
    for (let wi = 0; wi < parsed.workouts.length; wi++) {
      const w = parsed.workouts[wi] as Record<string, unknown>;
      if (!w.name || typeof w.name !== "string" || !w.name.trim()) {
        w.name = `Day ${wi + 1}`;
      }
      if (!Array.isArray(w.exercises)) {
        return {
          error: "validation_failed",
          code: "TOO_FEW_EXERCISES",
          field: `workouts[${wi}].exercises`,
          reason: `Workout "${w.name}" has no exercises`,
        };
      }
      // Filter out bad exercises instead of failing on first bad one
      const dropped = filterValidExercises(w.exercises, `workouts[${wi}]`);
      if (dropped > 0) {
        console.log(JSON.stringify({ event: "ai_exercises_filtered", workout: w.name, dropped, remaining: w.exercises.length }));
      }
      if (w.exercises.length < 2) {
        return {
          error: "validation_failed",
          code: "TOO_FEW_EXERCISES",
          field: `workouts[${wi}].exercises`,
          reason: `Workout "${w.name}" has fewer than 2 valid exercises after filtering`,
        };
      }
    }
  } else if (mode === "today") {
    if (!parsed.name || typeof parsed.name !== "string" || !(parsed.name as string).trim()) {
      parsed.name = "Today's Workout";
    }
    if (!Array.isArray(parsed.targetMuscles)) {
      parsed.targetMuscles = [];
    }
    if (!Array.isArray(parsed.exercises)) {
      return {
        error: "validation_failed",
        code: "TOO_FEW_EXERCISES",
        field: "exercises",
        reason: "Today's workout has no exercises",
      };
    }
    // Filter out bad exercises instead of failing on first bad one
    const dropped = filterValidExercises(parsed.exercises as Array<Record<string, unknown>>, "today");
    if (dropped > 0) {
      console.log(JSON.stringify({ event: "ai_exercises_filtered", mode: "today", dropped, remaining: (parsed.exercises as unknown[]).length }));
    }
    if ((parsed.exercises as unknown[]).length < 1) {
      return {
        error: "validation_failed",
        code: "TOO_FEW_EXERCISES",
        field: "exercises",
        reason: "Today's workout has no valid exercises after filtering",
      };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// AI output repair (1 retry on parse failure)
// ---------------------------------------------------------------------------

async function attemptRepair(
  rawContent: string,
  mode: string
): Promise<Record<string, unknown> | null> {
  const schemaHint =
    mode === "program"
      ? '{"workouts":[{"name":"...","exercises":[{"catalogId":"...","name":"...","scheme":"3x10"}]}]}'
      : '{"name":"...","targetMuscles":["CHEST"],"exercises":[{"catalogId":"...","name":"...","scheme":"3x10"}]}';

  try {
    const repairRes = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${OPENAI_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        messages: [
          {
            role: "system",
            content: `Fix the following malformed JSON so it matches this schema: ${schemaHint}\nReturn ONLY valid JSON, nothing else.`,
          },
          { role: "user", content: rawContent },
        ],
        temperature: 0.0,
        max_tokens: 2000,
        response_format: { type: "json_object" },
      }),
    });

    if (!repairRes.ok) return null;

    const repairData = await repairRes.json();
    const repaired = repairData.choices?.[0]?.message?.content;
    if (!repaired) return null;

    const cleaned = repaired
      .replace(/```json\s*/g, "")
      .replace(/```\s*/g, "")
      .trim();
    return JSON.parse(cleaned);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Main handler
// ---------------------------------------------------------------------------

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (!OPENAI_API_KEY) {
    return jsonResponse({ error: "OPENAI_API_KEY not configured" }, 500);
  }

  // Signed-in users only, bounded body, per-user daily cap (see _shared/guard.ts).
  const gate = await guard(req, { fn: "ai-workout-generator", dailyLimit: 40, maxBodyBytes: 200000 });
  if (!gate.ok) return gate.response;

  try {
    const body = gate.body;
    const { mode } = body;

    let system: string;
    let user: string;

    if (mode === "program") {
      const prompts = buildProgramPrompt(body);
      system = prompts.system;
      user = prompts.user;
    } else if (mode === "today") {
      const prompts = buildTodayPrompt(body);
      system = prompts.system;
      user = prompts.user;
    } else {
      return jsonResponse({ error: "Invalid mode. Use 'program' or 'today'." }, 400);
    }

    // Program always uses gpt-4o. For "today", honor the client's data-driven
    // modelHint (gpt-4o when the user has rich history/trends/coaching signal,
    // gpt-4o-mini otherwise), validated against an allow-list.
    const ALLOWED_MODELS = new Set(["gpt-4o", "gpt-4o-mini"]);
    const todayModel = ALLOWED_MODELS.has(body.modelHint) ? body.modelHint : "gpt-4o-mini";
    const model = mode === "program" ? "gpt-4o" : todayModel;

    // Only "today" streams (the hero surface). Program stays a blocking JSON call.
    const wantsStream = body.stream === true && mode === "today";

    // Lower temperature for "today" so it favors solid, standard workouts instead
    // of exotic exercise picks (0.8 read as "a trainer doing too much"). Program
    // keeps a bit more variety across a whole week.
    const temperature = mode === "today" ? 0.4 : 0.8;

    const openaiRes = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${OPENAI_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        temperature,
        max_tokens: 2000,
        response_format: { type: "json_object" },
        ...(wantsStream ? { stream: true } : {}),
      }),
    });

    if (!openaiRes.ok) {
      const errText = await openaiRes.text();
      console.error("OpenAI API error:", openaiRes.status, errText);
      return jsonResponse(
        { error: "AI service error", detail: openaiRes.status },
        502
      );
    }

    // -----------------------------------------------------------------------
    // STREAMING PATH (today only): emit a one-line preamble (the "note") as soon
    // as it's complete, then each exercise object as it finishes, then a final
    // "done" with the validated workout. Mirrors the ai-coach SSE emitter.
    // -----------------------------------------------------------------------
    if (wantsStream && openaiRes.body) {
      const encoder = new TextEncoder();
      const decoder = new TextDecoder();
      const reader = openaiRes.body.getReader();

      const sseStream = new ReadableStream({
        async start(controller) {
          let fullText = "";
          let exercisesSent = 0;
          let preambleSent = false;
          const send = (obj: unknown) =>
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));

          try {
            let sseBuffer = "";
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              sseBuffer += decoder.decode(value, { stream: true });
              const lines = sseBuffer.split("\n");
              sseBuffer = lines.pop() || "";

              for (const line of lines) {
                if (!line.startsWith("data: ")) continue;
                const payload = line.slice(6).trim();
                if (payload === "[DONE]") continue;
                try {
                  const chunk = JSON.parse(payload);
                  const delta = chunk.choices?.[0]?.delta?.content;
                  if (delta) fullText += delta;
                } catch {
                  // skip malformed chunk
                }
              }

              // Preamble: emit the "note" field once its closing quote arrives.
              if (!preambleSent) {
                const noteMatch = fullText.match(/"note"\s*:\s*"((?:[^"\\]|\\.)*)"/);
                if (noteMatch) {
                  let note = noteMatch[1];
                  try { note = JSON.parse(`"${note}"`); } catch { /* keep raw */ }
                  if (note) send({ type: "preamble", text: note });
                  preambleSent = true;
                }
              }

              // Exercises: brace-walk the "exercises":[ … ] array, emit each new
              // complete object (skipping string contents so braces in strings
              // don't miscount).
              const exMatch = fullText.match(/"exercises"\s*:\s*\[/);
              if (exMatch) {
                const arrayStart = fullText.indexOf("[", exMatch.index);
                let depth = 0;
                let objStart = -1;
                let objectIndex = 0;
                for (let i = arrayStart + 1; i < fullText.length; i++) {
                  const ch = fullText[i];
                  if (ch === '"') {
                    i++;
                    while (i < fullText.length && fullText[i] !== '"') {
                      if (fullText[i] === '\\') i++;
                      i++;
                    }
                    continue;
                  }
                  if (ch === '{') {
                    if (depth === 0) objStart = i;
                    depth++;
                  } else if (ch === '}') {
                    depth--;
                    if (depth === 0 && objStart >= 0) {
                      if (objectIndex >= exercisesSent) {
                        try {
                          const ex = JSON.parse(fullText.slice(objStart, i + 1));
                          send({ type: "exercise", data: ex });
                        } catch {
                          // malformed object — skip permanently
                        }
                        exercisesSent = objectIndex + 1;
                      }
                      objectIndex++;
                      objStart = -1;
                    }
                  }
                }
              }
            }

            // Stream finished — parse + validate the full workout.
            const cleaned = fullText.replace(/```json\s*/g, "").replace(/```\s*/g, "").trim();
            let parsed;
            try {
              parsed = JSON.parse(cleaned);
            } catch {
              console.log(JSON.stringify({ event: "ai_parse_fail", feature: "today", contentPreview: fullText.slice(0, 200) }));
              send({ type: "error", message: "parse_fail" });
              controller.close();
              return;
            }
            const valErr = validateWorkoutOutput(parsed, "today");
            if (valErr) {
              console.log(JSON.stringify({ event: "ai_schema_fail", feature: "today", code: valErr.code, field: valErr.field }));
              send({ type: "error", message: "schema_fail" });
              controller.close();
              return;
            }
            console.log(JSON.stringify({ event: "ai_success", feature: "today", model, streamed: true }));
            send({ type: "done", data: parsed });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            console.error("Generator stream error:", msg);
            send({ type: "error", message: msg });
          } finally {
            controller.close();
          }
        },
      });

      return new Response(sseStream, {
        headers: {
          ...corsHeaders,
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          "Connection": "keep-alive",
        },
      });
    }

    const openaiData = await openaiRes.json();
    const usage = openaiData.usage;
    const content = openaiData.choices?.[0]?.message?.content || "{}";

    let parsed;
    try {
      const cleaned = content
        .replace(/```json\s*/g, "")
        .replace(/```\s*/g, "")
        .trim();
      parsed = JSON.parse(cleaned);
    } catch {
      console.log(JSON.stringify({ event: "ai_parse_fail", feature: mode, contentPreview: content.slice(0, 200) }));
      console.error("Failed to parse AI response, attempting repair:", content.slice(0, 200));
      // Attempt repair: 1 extra API call
      const repaired = await attemptRepair(content, mode);
      if (repaired) {
        const valErr = validateWorkoutOutput(repaired, mode);
        if (!valErr) {
          console.log(JSON.stringify({ event: "ai_repair_success", feature: mode }));
          return jsonResponse(repaired);
        }
        console.log(JSON.stringify({ event: "ai_schema_fail", feature: mode, code: valErr.code, field: valErr.field }));
        console.error("Repaired JSON failed validation:", valErr);
        return jsonResponse(valErr, 422);
      }
      return jsonResponse({ error: "Failed to parse AI response" }, 502);
    }

    // Validate the parsed output
    const validationError = validateWorkoutOutput(parsed, mode);
    if (validationError) {
      console.log(JSON.stringify({ event: "ai_schema_fail", feature: mode, code: validationError.code, field: validationError.field }));
      console.error("Workout validation failed:", validationError);
      return jsonResponse(validationError, 422);
    }

    console.log(JSON.stringify({
      event: "ai_success",
      feature: mode,
      model,
      promptTokens: usage?.prompt_tokens,
      completionTokens: usage?.completion_tokens,
      totalTokens: usage?.total_tokens,
    }));

    return jsonResponse(parsed);
  } catch (err) {
    console.error("Edge function error:", err);
    return jsonResponse({ error: "Internal error" }, 500);
  }
});
