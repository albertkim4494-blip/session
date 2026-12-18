import { LS_KEY, LS_BACKUP_KEY } from "./constants.js";
import { ensureCadence, normalizeSplit } from "./cadence.js";

/**
 * Stamp `completed` flag on all log sets that are missing it.
 * Past data with reps > 0 → completed; today's data → not completed.
 * Mutates the state object in place.
 */
function migrateCompletedFlag(st) {
  if (!st?.logsByDate || typeof st.logsByDate !== "object") return;
  const todayKey = new Date().toISOString().slice(0, 10);

  for (const dk of Object.keys(st.logsByDate)) {
    const dayLogs = st.logsByDate[dk];
    if (!dayLogs || typeof dayLogs !== "object") continue;
    for (const exId of Object.keys(dayLogs)) {
      const exLog = dayLogs[exId];
      if (!exLog?.sets || !Array.isArray(exLog.sets)) continue;
      for (const s of exLog.sets) {
        if (s.completed === undefined) {
          s.completed = dk !== todayKey && Number(s.reps) > 0;
        }
      }
    }
  }
}

/** Local-time YYYY-MM-DD (date keys are local dates, never UTC). */
function localDateKey(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/**
 * Decide which copy wins when both this device and the cloud hold data.
 * Returns "local" or "cloud".
 *
 * `meta.editedAt` is stamped only on real edits. `meta.updatedAt` is NOT a
 * reliable edit time on older data: it used to be re-stamped on every app
 * launch, so it only says which device was opened last. When either side lacks
 * `editedAt`, fall back to the content itself: the copy whose newest logged day
 * is later wins, then the one with more logged days, then `updatedAt`.
 */
export function pickSyncSource(local, cloud) {
  const le = Number(local?.meta?.editedAt) || 0;
  const ce = Number(cloud?.meta?.editedAt) || 0;
  if (le && ce) return le > ce ? "local" : "cloud";

  const logDays = (st) =>
    Object.keys(st?.logsByDate || {}).filter((dk) => {
      const day = st.logsByDate[dk];
      return day && typeof day === "object" && Object.keys(day).length > 0;
    });
  const lDays = logDays(local);
  const cDays = logDays(cloud);
  const lLast = lDays.reduce((a, b) => (b > a ? b : a), "");
  const cLast = cDays.reduce((a, b) => (b > a ? b : a), "");
  if (lLast !== cLast) return lLast > cLast ? "local" : "cloud";
  if (lDays.length !== cDays.length) return lDays.length > cDays.length ? "local" : "cloud";

  const lu = Number(local?.meta?.updatedAt) || 0;
  const cu = Number(cloud?.meta?.updatedAt) || 0;
  return lu > cu ? "local" : "cloud";
}

/**
 * Find an exercise by ID across all state locations:
 * program workouts, daily workouts, session additions, and session-override swap replacements.
 */
export function findExerciseById(st, exerciseId) {
  for (const wk of (st.program?.workouts || [])) {
    const found = (wk.exercises || []).find((e) => e.id === exerciseId);
    if (found) return found;
  }
  for (const wk of Object.values(st.dailyWorkouts || {}).flat()) {
    const found = (wk.exercises || []).find((e) => e.id === exerciseId);
    if (found) return found;
  }
  for (const dateAdds of Object.values(st.sessionAdditions || {})) {
    for (const exArr of Object.values(dateAdds || {})) {
      const found = exArr.find((e) => e.id === exerciseId);
      if (found) return found;
    }
  }
  for (const wOverrides of Object.values(st.sessionOverrides || {})) {
    for (const exOverrides of Object.values(wOverrides || {})) {
      for (const ov of Object.values(exOverrides || {})) {
        if (ov?.type === "swap" && ov.replacement?.id === exerciseId) return ov.replacement;
      }
    }
  }
  return null;
}

/**
 * Apply a callback to every exercise across all state locations.
 * Used for toggling properties on a matching exercise by ID.
 */
export function forEachExercise(st, callback) {
  for (const wk of (st.program?.workouts || [])) {
    for (const ex of (wk.exercises || [])) callback(ex);
  }
  for (const key of Object.keys(st.dailyWorkouts || {})) {
    const dayWorkouts = st.dailyWorkouts[key];
    if (!Array.isArray(dayWorkouts)) continue;
    for (const wk of dayWorkouts) {
      for (const ex of (wk.exercises || [])) callback(ex);
    }
  }
  for (const key of Object.keys(st.sessionAdditions || {})) {
    for (const exArr of Object.values(st.sessionAdditions[key] || {})) {
      if (!Array.isArray(exArr)) continue;
      for (const ex of exArr) callback(ex);
    }
  }
  for (const wOverrides of Object.values(st.sessionOverrides || {})) {
    for (const exOverrides of Object.values(wOverrides || {})) {
      for (const ov of Object.values(exOverrides || {})) {
        if (ov?.type === "swap" && ov.replacement) callback(ov.replacement);
      }
    }
  }
}

export function safeParse(json, fallback) {
  try {
    const v = JSON.parse(json);
    return v ?? fallback;
  } catch {
    return fallback;
  }
}

export function uid(prefix = "id") {
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}_${Date.now().toString(36)}`;
}

function defaultWorkouts() {
  return [
    {
      id: uid("w"),
      name: "Baseline",
      category: "Baseline",
      exercises: [
        { id: uid("ex"), name: "Push Ups", unit: "reps" },
        { id: uid("ex"), name: "Pull Ups", unit: "reps" },
        { id: uid("ex"), name: "Squats", unit: "reps" },
        { id: uid("ex"), name: "Face Pulls", unit: "reps" },
      ],
    },
    {
      id: uid("w"),
      name: "Workout A",
      category: "Workout",
      exercises: [
        { id: uid("ex"), name: "Incline Bench Press", unit: "reps" },
        { id: uid("ex"), name: "Row", unit: "reps" },
      ],
    },
    {
      id: uid("w"),
      name: "Workout B",
      category: "Workout",
      exercises: [
        { id: uid("ex"), name: "Overhead Press", unit: "reps" },
        { id: uid("ex"), name: "Pull Down", unit: "reps" },
      ],
    },
  ];
}

export function makeDefaultState() {
  return {
    version: 1,
    program: {
      workouts: defaultWorkouts(),
      splits: [],
    },
    customExercises: [],
    dailyWorkouts: {},
    todaySessions: {},
    todayDismissed: {},
    cadenceDriftDismissals: {},
    sessionOverrides: {},
    sessionAdditions: {},
    logsByDate: {},
    // Post-session difficulty feedback, keyed by date: { [YYYY-MM-DD]: { difficulty, ts } }.
    // Drives generation preferences (see trainingSignals.buildGenerationPreferences).
    sessionFeedback: {},
    // Active weekly-plan scaffold for Generate Today (null = none). Shape:
    // { weekStart, daysPerWeek, duration, splitId, splitLabel, slots:[{id,focus,label}] }.
    weeklyPlan: null,
    preferences: {
      defaultRestSec: 90,
      timerSound: true,
      timerSoundType: "beep",
      restTimerEnabled: true,
      restTimerSoundType: "beep",
      measurementSystem: "imperial",
      equipment: ["full_gym"],
      theme: "dark",
      weekStartsOn: 0,
      exerciseRestTimes: {},
      isPro: false,
      aiEnabled: true,
    },
    meta: {
      createdAt: Date.now(),
      updatedAt: 0,
    },
  };
}

/**
 * Normalize a raw state object: merge with defaults, fix missing/invalid fields.
 * Used by both loadState (localStorage) and cloud sync to ensure consistent structure.
 */
export function normalizeState(st) {
  if (!st || typeof st !== "object") return makeDefaultState();

  const rawProgram = st.program && typeof st.program === "object" ? st.program : {};
  const rawWorkouts = Array.isArray(rawProgram.workouts) ? rawProgram.workouts : [];
  const rawSplits = Array.isArray(rawProgram.splits) ? rawProgram.splits : [];

  const next = {
    ...makeDefaultState(),
    ...st,
    program: { ...rawProgram, workouts: rawWorkouts, splits: rawSplits },
    customExercises: Array.isArray(st.customExercises)
      ? st.customExercises.map((ex) => ({
          ...ex,
          muscles: ex.muscles && ex.muscles.primary ? ex.muscles : { primary: [] },
          equipment: Array.isArray(ex.equipment) ? ex.equipment : [],
          tags: Array.isArray(ex.tags) ? ex.tags : [],
          movement: ex.movement || "",
          aliases: ex.aliases || [],
        }))
      : [],
    dailyWorkouts: st.dailyWorkouts && typeof st.dailyWorkouts === "object"
      ? Object.fromEntries(
          Object.entries(st.dailyWorkouts).filter(([, v]) => Array.isArray(v))
        )
      : {},
    todaySessions: st.todaySessions && typeof st.todaySessions === "object" ? st.todaySessions : {},
    todayDismissed: st.todayDismissed && typeof st.todayDismissed === "object" ? st.todayDismissed : {},
    cadenceDriftDismissals: st.cadenceDriftDismissals && typeof st.cadenceDriftDismissals === "object" ? st.cadenceDriftDismissals : {},
    sessionOverrides: st.sessionOverrides && typeof st.sessionOverrides === "object" ? st.sessionOverrides : {},
    sessionAdditions: st.sessionAdditions && typeof st.sessionAdditions === "object" ? st.sessionAdditions : {},
    logsByDate: st.logsByDate && typeof st.logsByDate === "object" ? st.logsByDate : {},
    sessionFeedback: st.sessionFeedback && typeof st.sessionFeedback === "object" ? st.sessionFeedback : {},
    // Valid weekly plan is an object with a weekStart; anything else → null.
    weeklyPlan: st.weeklyPlan && typeof st.weeklyPlan === "object" && st.weeklyPlan.weekStart ? st.weeklyPlan : null,
    meta: {
      createdAt: st.meta?.createdAt ?? Date.now(),
      updatedAt: st.meta?.updatedAt ?? 0,
      // Real-edit timestamp used by pickSyncSource; absent on legacy data.
      ...(st.meta?.editedAt ? { editedAt: st.meta.editedAt } : {}),
    },
  };

  // Merge preferences with defaults for existing users
  const defaultPrefs = makeDefaultState().preferences;
  next.preferences = { ...defaultPrefs, ...(next.preferences || {}) };
  if (!next.preferences.exerciseRestTimes || typeof next.preferences.exerciseRestTimes !== "object") {
    next.preferences.exerciseRestTimes = {};
  }
  // Strip legacy exerciseCategories if present (overrides/customGroups/categoryOrder removed)
  delete next.preferences.exerciseCategories;

  // Coerce any retired theme keys (spring / whimsical / pastel) back to dark.
  if (!["dark", "light", "japandi"].includes(next.preferences.theme)) {
    next.preferences.theme = "dark";
  }

  // Coerce weekStartsOn to a valid JS day-of-week (0=Sun .. 6=Sat).
  const ws = Number(next.preferences.weekStartsOn);
  next.preferences.weekStartsOn = Number.isInteger(ws) && ws >= 0 && ws <= 6 ? ws : 0;

  // Pro entitlement flag — coerce to a strict boolean. Source of truth is a
  // DEV-only toggle today; RevenueCat drives it in Phase 3 (see entitlements.js).
  next.preferences.isPro = next.preferences.isPro === true;

  // AI features on/off — controls whether training data is sent to the AI
  // provider (including the automatic coach fetch). Default on; coerce boolean.
  next.preferences.aiEnabled = next.preferences.aiEnabled !== false;

  // Clean up legacy standalone localStorage keys (migration complete)
  try {
    localStorage.removeItem("wt_theme");
    localStorage.removeItem("wt_equipment");
    localStorage.removeItem("wt_measurement_system");
  } catch {
    // localStorage may be unavailable (SSR, private browsing)
  }

  // Migrate equipment from legacy string to array format
  if (typeof next.preferences.equipment === "string") {
    const map = { home: [], basic: ["dumbbell", "kettlebell"], gym: ["full_gym"] };
    next.preferences.equipment = map[next.preferences.equipment] || ["full_gym"];
  }
  if (!Array.isArray(next.preferences.equipment)) {
    next.preferences.equipment = ["full_gym"];
  }

  // Clean up per-date session data older than 30 days.
  // dailyWorkouts / sessionAdditions / sessionOverrides hold the only copy of the
  // exercise names + units for logs keyed by their ids, so a date that has logs
  // keeps them forever — pruning those orphans the history ("Unknown" lifts).
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - 30);
  const cutoffKey = localDateKey(cutoff);
  const dayHasLogs = (dk) => {
    const day = next.logsByDate?.[dk];
    return !!day && typeof day === "object" && Object.keys(day).length > 0;
  };
  for (const field of ["todaySessions", "todayDismissed"]) {
    if (!next[field]) continue;
    for (const dk of Object.keys(next[field])) {
      if (dk < cutoffKey) delete next[field][dk];
    }
  }
  for (const field of ["sessionOverrides", "sessionAdditions", "dailyWorkouts"]) {
    if (!next[field]) continue;
    for (const dk of Object.keys(next[field])) {
      if (dk < cutoffKey && !dayHasLogs(dk)) delete next[field][dk];
    }
  }

  migrateCompletedFlag(next);

  // Ensure every workout has valid structure, a category, and a cadence
  next.program.workouts = next.program.workouts.map((w) => {
    const next = {
      ...w,
      exercises: Array.isArray(w.exercises) ? w.exercises : [],
      category:
        typeof w.category === "string" && w.category.trim()
          ? w.category.trim()
          : "Workout",
    };
    ensureCadence(next);
    return next;
  });

  // Splits collection (new in cadence v1) — coerce to valid shape, drop invalid entries
  next.program.splits = next.program.splits
    .map((s) => normalizeSplit(s))
    .filter(Boolean);

  return next;
}

export function loadState() {
  const raw = localStorage.getItem(LS_KEY);
  if (!raw) return makeDefaultState();

  const st = safeParse(raw, null);
  return normalizeState(st);
}

export function persistState(state) {
  try {
    const currentData = localStorage.getItem(LS_KEY);
    if (currentData) {
      try {
        localStorage.setItem(LS_BACKUP_KEY, currentData);
      } catch (backupError) {
        console.warn("Could not create backup:", backupError);
      }
    }

    localStorage.setItem(LS_KEY, JSON.stringify(state));
    return { success: true };
  } catch (error) {
    console.error("Failed to save data:", error);

    let message = "Could not save your workout data. ";
    if (error.name === "QuotaExceededError") {
      message += "Storage is full. Try exporting and clearing old data.";
    } else {
      message += "Please try again or export your data as backup.";
    }

    return { success: false, error: message };
  }
}
