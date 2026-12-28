const fs = require("fs");
const path = require("path");
const { isHike, hikeStats } = require("./hike");
const { weatherFor, weatherLine } = require("./weather");
const { runPatterns } = require("./patterns");

const ROOT_DIR = path.join(__dirname, "..");
const OUT_DIR = path.join(ROOT_DIR, "runs");
const TOKEN_FILE = path.join(ROOT_DIR, ".strava-refresh-token");

// Load a local .env for development (never committed; see .env.example).
// In GitHub Actions the values come from repository secrets instead.
const ENV_FILE = path.join(ROOT_DIR, ".env");
if (fs.existsSync(ENV_FILE) && typeof process.loadEnvFile === "function") {
  process.loadEnvFile(ENV_FILE);
}

// AI coach provider, first key that is set wins: Amazon Bedrock (Anthropic Messages
// format, Bedrock API key as a bearer token), the Anthropic API, then OpenRouter.
const bedrockKey = process.env.BEDROCK_API_KEY;
const bedrockModel = process.env.BEDROCK_MODEL || "au.anthropic.claude-sonnet-4-6";
const bedrockUrl = process.env.BEDROCK_MESSAGES_URL
  || "https://bedrock-runtime.ap-southeast-2.amazonaws.com/anthropic/v1/messages";
const anthropicKey = process.env.ANTHROPIC_API_KEY;
const anthropicModel = process.env.ANTHROPIC_MODEL || "claude-haiku-5-5";
const openRouterKey = process.env.OPENROUTER_API_KEY;
const openRouterModel = process.env.OPENROUTER_MODEL || "anthropic/claude-haiku-5.5";
const llm = bedrockKey
  ? { provider: "anthropic", label: "Bedrock", key: bedrockKey, model: bedrockModel, url: bedrockUrl,
      // Bedrock accepts API version 2026-10-21 only for Claude 4.7+, so pin the older one.
      headers: { Authorization: `Bearer ${bedrockKey}`, "anthropic-version": "2023-06-01" } }
  : anthropicKey
  ? { provider: "anthropic", label: "Anthropic", key: anthropicKey, model: anthropicModel,
      url: "https://api.anthropic.com/v1/messages",
      headers: { "x-api-key": anthropicKey, "anthropic-version": "2026-10-21" } }
  : { provider: "openrouter", label: "OpenRouter", key: openRouterKey, model: openRouterModel };

// Strava credentials are read lazily so `tips` mode works without them.
function getStravaCredentials() {
  const clientId = process.env.STRAVA_CLIENT_ID;
  const clientSecret = process.env.STRAVA_CLIENT_SECRET;
  const storedToken = fs.existsSync(TOKEN_FILE) ? fs.readFileSync(TOKEN_FILE, "utf8").trim() : null;
  const refreshToken = process.env.STRAVA_REFRESH_TOKEN || storedToken;
  const missing = [
    !clientId && "STRAVA_CLIENT_ID",
    !clientSecret && "STRAVA_CLIENT_SECRET",
    !refreshToken && "STRAVA_REFRESH_TOKEN",
  ].filter(Boolean);
  if (missing.length) {
    throw new Error(
      `Missing Strava credentials: ${missing.join(", ")}. ` +
      "Set them as environment variables (GitHub repo secrets in Actions, or a local .env copied from .env.example)."
    );
  }
  return { clientId, clientSecret, refreshToken };
}

async function getAccessToken() {
  const { clientId, clientSecret, refreshToken } = getStravaCredentials();
  const res = await fetch("https://www.strava.com/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }),
  });
  if (!res.ok) throw new Error(`Token refresh failed: ${res.status}`);
  const j = await res.json();
  if (j.refresh_token && j.refresh_token !== refreshToken) {
    fs.writeFileSync(TOKEN_FILE, j.refresh_token);
    console.log("Strava refresh token rotated; new token saved.");
  }
  return j.access_token;
}

async function stravaGet(url, token) {
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) {
    if(res.status === 404) return null; 
    const hint = res.status === 401
      ? " (the refresh token works but lacks the activity:read_all scope; re-authorise and dispatch the workflow with strava_code:<code>, see CLAUDE.md)"
      : "";
    throw new Error(`Strava GET ${url} failed: ${res.status}${hint}`);
  }
  return res.json();
}

function pick(streams, key) {
  if (!streams) return null;
  if (Array.isArray(streams)) {
    const s = streams.find((x) => x.type === key);
    return s ? s.data : null;
  }
  const s = streams[key];
  return s && s.data ? s.data : null;
}

function mmss(totalSec) {
  const m = Math.floor(totalSec / 60);
  const s = Math.round(totalSec % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

// m:ss from seconds, rounding the total first so 419.6 s gives "7:00", not "6:60".
function secondsToMSS(sec) {
  const total = Math.round(sec);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}
function paceFromSpeed(speed) {
  if (!speed || speed <= 0) return "";
  return secondsToMSS(1000 / speed);
}


function buildRun(activity, streams) {
  const loc = pick(streams, "latlng") || [];
  const hr = pick(streams, "heartrate") || [];
  const alt = pick(streams, "altitude") || [];
  const dist = pick(streams, "distance") || [];
  const vel = pick(streams, "velocity_smooth") || [];
  const grade = pick(streams, "grade_smooth") || dist.map(() => 0);
  const time = pick(streams, "time") || dist.map((_, i) => i);

  const n = loc.length;
  const safe = (arr, fill) => {
    if (arr && arr.length === n) return arr;
    const out = new Array(n);
    for (let i = 0; i < n; i++) out[i] = arr && arr[i] != null ? arr[i] : fill;
    return out;
  };

  const distanceKm = Math.round((activity.distance / 10)) / 100;

  const run = {
    id: activity.id,
    name: activity.name || "",
    sport: activity.sport_type || activity.type || "Run",
    date: activity.start_date_local ? activity.start_date_local.replace("T", " ").slice(0, 16) : "",
    distance_km: distanceKm,
    elev_gain_m: Math.round(activity.total_elevation_gain || 0),
    moving: mmss(activity.moving_time || 0),
    pace: paceFromSpeed(activity.average_speed),
    avg_hr: activity.average_heartrate != null ? Math.round(activity.average_heartrate) : null,
    max_hr: activity.max_heartrate != null ? Math.round(activity.max_heartrate) : null,
    calories: activity.calories != null ? Math.round(activity.calories) : null,
    streams: {
      location: loc,
      hr: safe(hr, 0),
      alt: safe(alt, 0),
      dist: safe(dist, 0),
      vel: safe(vel, 0),
      grade: safe(grade, 0),
      time: safe(time, 0),
    },
  };
  if (isHike(run)) run.hike = hikeStats(run.streams);
  return run;
}

const avg = a => a.length ? a.reduce((s, x) => s + x, 0) / a.length : null;
const pad = n => String(n).padStart(2, "0");
function paceStr(v) {
  if (!v || v <= 0.3) return "walk";
  return secondsToMSS(1000 / v);
}
function paceSeconds(pace) {
  if (!pace || typeof pace !== "string" || !pace.includes(":")) return null;
  const [m, s] = pace.split(":").map(Number);
  if (Number.isNaN(m) || Number.isNaN(s)) return null;
  return m * 60 + s;
}
function formatPace(sec) {
  if (!sec && sec !== 0) return "";
  return secondsToMSS(sec);
}
function hv(arr, i) {
  for (let d = 0; d < arr.length; d++) {
    if (arr[i + d] != null && arr[i + d] > 30) return arr[i + d];
    if (arr[i - d] != null && arr[i - d] > 30) return arr[i - d];
  }
  return null;
}
function seededRandom(seed) {
  let t = seed >>> 0;
  return () => {
    t += 0x6D2B79F5;
    let x = Math.imul(t ^ (t >>> 15), 1 | t);
    x ^= x + Math.imul(x ^ (x >>> 7), 61 | x);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}
function mean(arr) {
  const vals = arr.filter(v => typeof v === "number" && !Number.isNaN(v));
  return vals.length ? vals.reduce((s, v) => s + v, 0) / vals.length : null;
}
function round1(v) {
  return v == null ? null : Math.round(v * 10) / 10;
}
function round5(v) {
  return v == null ? null : Math.round(v * 100000) / 100000;
}
// Strava's per-sample grade comes from GPS altitude and is noisy: on flat ground it
// still shows 20-40% spikes (worst where GPS drops out). The coach sees grade measured
// over ~100 m of median-filtered altitude instead, with GPS-gap samples left out, plus a
// whole-run terrain class so a flat run is never described as hilly.
function terrainProfile(streams = {}) {
  const { dist = [], alt = [], time = [] } = streams;
  const n = dist.length;
  const out = { grade: new Array(n).fill(null), terrain: null };
  if (!n || alt.length !== n) return out;
  const bad = new Array(n).fill(false);
  for (let i = 1; i < n; i++) {
    const dt = (time[i] || 0) - (time[i - 1] || 0);
    const dd = (dist[i] || 0) - (dist[i - 1] || 0);
    if (dd > 30 || (dt > 5 && dd > 15)) for (let k = Math.max(0, i - 8); k <= Math.min(n - 1, i + 3); k++) bad[k] = true;
  }
  const smooth = new Array(n);
  for (let i = 0; i < n; i++) {
    const w = [];
    for (let k = Math.max(0, i - 7); k <= Math.min(n - 1, i + 7); k++) if (!bad[k] && typeof alt[k] === "number") w.push(alt[k]);
    smooth[i] = w.length ? w.sort((a, b) => a - b)[w.length >> 1] : null;
  }
  for (let i = 0, lo = 0, hi = 0; i < n; i++) {
    while (lo < i && dist[i] - dist[lo] > 50) lo++;
    while (hi < n - 1 && dist[hi + 1] - dist[i] <= 50) hi++;
    const run = dist[hi] - dist[lo];
    if (bad[i] || run < 60 || smooth[lo] == null || smooth[hi] == null) continue;
    out.grade[i] = round1(clamp(((smooth[hi] - smooth[lo]) / run) * 100, -45, 45));
  }
  const vals = smooth.filter(v => v != null);
  let gain = 0, ref = vals[0];
  for (const v of vals) { if (v > ref + 2) { gain += v - ref; ref = v; } else if (v < ref) ref = v; }
  const km = (dist[n - 1] || 0) / 1000;
  const range = vals.length ? Math.max(...vals) - Math.min(...vals) : 0;
  const perKm = km > 0 ? gain / km : 0;
  const steady = out.grade.filter(g => g != null);
  const share = t => steady.length ? Math.round((steady.filter(g => Math.abs(g) >= t).length / steady.length) * 100) : 0;
  out.terrain = {
    class: perKm < 10 && range < 30 ? "flat" : perKm < 25 ? "rolling" : "hilly",
    climb_m_per_km: round1(perKm),
    altitude_range_m: Math.round(range),
    pct_of_run_at_5pct_or_steeper: share(5),
    pct_of_run_at_10pct_or_steeper: share(10)
  };
  return out;
}
function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}
function tryParseDate(v) {
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}
function parseJsonBlock(text) {
  if (!text) return null;
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}
function localText(en, zh) {
  return { en, zh };
}
function pickLocalized(v, lang = "en") {
  if (v == null) return "";
  if (typeof v === "string") return v;
  if (typeof v === "object") return lang === "zh" ? (v.zh || v.en || "") : (v.en || v.zh || "");
  return String(v);
}
// How the last runs started and where they were broken up, so the coach can speak about habits.
function patternHistory(runs) {
  return runs.slice(0, 8).map(r => ({ r, p: runPatterns(r) })).filter(x => x.p).map(({ r, p }) => ({
    date: r.date.slice(0, 10), distance_km: r.distance_km, elapsed_min: p.elapsed_min,
    early_hr_spike: p.hr_spikes.filter(s => s.from_min < 12).map(s => `${s.peak} bpm at ${s.from_min}-${s.to_min} min, ${s.verdict}`)[0] || null,
    first_break_min: p.first_break_min, standing_seconds: p.total_standing_seconds
  }));
}
const PATTERN_RULES = [
  "run_patterns is computed with fixed rules; trust it over your own reading of telemetry for heart-rate spikes and breaks.",
  "Heart-rate spikes: at most ONE note for the whole run, only if run_patterns.hr_spikes is not empty, never type critical.",
  "For verdict likely_sensor say the peak is probably a wrist-sensor reading error (heart rate jumped or fell faster than a heart does while pace stayed steady), give settled_hr as the number to trust, and suggest running the start by breathing (full sentences) and comparing with a chest strap once. Say probably, not certainly.",
  "For verdict gradual treat it as real effort: an early start slightly too fast or no warm-up; suggest 5 minutes of brisk walking and easy jogging first.",
  "Do not speculate about arrhythmia, stress events or illness and do not use alarming words for a spike. A likely_sensor note may end with one calm sentence: if a chest strap shows the same peak, or it comes with a racing or fluttering feeling, dizziness or chest discomfort, get it checked. Never quote a likely_sensor peak as max heart rate; use max_hr_without_sensor_spikes.",
  "Breaks: if run_patterns.breaks is not empty, write one or two notes on break choice, not one per break. The athlete stops on purpose for water, food or a breather; heart rate dropping towards 100 in a stop is good recovery, not a problem or a sign of fatigue. Do not guess traffic, dizziness or fatigue.",
  "Judge a break by: when it came (first_break_min), whether effort called for it (hr_change_in_5min_before near zero means it was habit or thirst, not need), how long it was, how fast heart rate returned (minutes_to_regain_hr) and pace after versus before. If previous_run_patterns shows breaks at a similar minute, name the habit.",
  "Tie one break note to the next race in upcoming_races that has planned_fuel_stops: name the race, compare this break with the planned stop times, and give one concrete change for the next similar run, such as moving the first stop 5-10 minutes later towards the first planned gel, drinking while walking instead of standing, or keeping a refill to about 60-90 seconds. Training stops do not need to be eliminated; long stops after an easy run are fine if they are not race practice.",
  "at_min and first_break_min are MINUTES since the start, km is distance: never mix them up. Compare breaks with the race by elapsed minutes, because race kilometres with big climbs take much longer.",
  "For sensor accuracy the only valid tips are wearing the watch snug about a finger-width above the wrist bone, warming up, and a chest-strap comparison.",
  "Only call a pace drop a fade if it is not one of the listed breaks. Do not repeat advice in two notes."
];
const WEATHER_RULE = "Weather, when present in run_summary, is modelled for the area: at most one note may link it to heart rate or effort, " +
  "and only when it is clearly hot, humid, cold or windy or differs clearly from recent_runs. Say it may have contributed, never that it was the cause. " +
  "If it is missing, do not mention weather.";
function buildRecentHistory(recentRuns) {
  const paceVals = recentRuns.map(r => paceSeconds(r.pace)).filter(v => v != null);
  const distVals = recentRuns.map(r => r.distance_km).filter(v => typeof v === "number");
  const elevVals = recentRuns.map(r => r.elev_gain_m).filter(v => typeof v === "number");
  const hrVals = recentRuns.map(r => r.avg_hr).filter(v => typeof v === "number");
  const maxHrVals = recentRuns.map(r => runPatterns(r)?.max_hr_without_sensor_spikes ?? r.max_hr).filter(v => typeof v === "number");
  return {
    count: recentRuns.length,
    avg_distance_km: round1(mean(distVals)),
    avg_pace: paceVals.length ? formatPace(Math.round(mean(paceVals))) : null,
    avg_hr: hrVals.length ? Math.round(mean(hrVals)) : null,
    max_recent_hr: maxHrVals.length ? Math.max(...maxHrVals) : null,
    avg_elev_gain_m: elevVals.length ? Math.round(mean(elevVals)) : null,
    recent_runs: recentRuns.slice(0, 8).map(r => ({
      id: r.id,
      name: r.name,
      date: r.date,
      distance_km: r.distance_km,
      pace: r.pace,
      avg_hr: r.avg_hr,
      max_hr: r.max_hr,
      elev_gain_m: r.elev_gain_m,
      ...(r.weather ? { weather: weatherLine(r.weather) } : {})
    }))
  };
}
function buildLLMRunContext(runData) {
  const { dist = [], alt = [], hr = [], vel = [], grade = [], time = [], location = [] } = runData.streams || {};
  const n = dist.length;
  if (!n) return null;
  const { grade: tGrade, terrain } = terrainProfile(runData.streams);
  const maxPoints = runData.distance_km <= 8 ? 900 : runData.distance_km <= 20 ? 1200 : 1600;
  const step = Math.max(1, Math.ceil(n / maxPoints));
  const telemetry_points = [];
  for (let i = 0; i < n; i += step) {
    const gps = location[i] || [];
    telemetry_points.push({
      idx: i,
      km: round1((dist[i] || 0) / 1000),
      seconds: time[i] || 0,
      altitude_m: round1(alt[i] || 0),
      hr: hr[i] > 30 ? Math.round(hr[i]) : null,
      pace: vel[i] > 0.3 ? paceStr(vel[i]) : null,
      grade_pct: tGrade[i],
      lat: round5(gps[0]),
      lng: round5(gps[1])
    });
  }
  if (telemetry_points[telemetry_points.length - 1]?.idx !== n - 1) {
    const gps = location[n - 1] || [];
    telemetry_points.push({
      idx: n - 1,
      km: round1((dist[n - 1] || 0) / 1000),
      seconds: time[n - 1] || 0,
      altitude_m: round1(alt[n - 1] || 0),
      hr: hr[n - 1] > 30 ? Math.round(hr[n - 1]) : null,
      pace: vel[n - 1] > 0.3 ? paceStr(vel[n - 1]) : null,
      grade_pct: tGrade[n - 1],
      lat: round5(gps[0]),
      lng: round5(gps[1])
    });
  }
  let fastestIdx = 0;
  let steepestUpIdx = 0;
  let steepestDownIdx = 0;
  let highestIdx = 0;
  let maxHrIdx = 0;
  for (let i = 1; i < n; i++) {
    if ((vel[i] || 0) > (vel[fastestIdx] || 0)) fastestIdx = i;
    if ((tGrade[i] || 0) > (tGrade[steepestUpIdx] || 0)) steepestUpIdx = i;
    if ((tGrade[i] || 0) < (tGrade[steepestDownIdx] || 0)) steepestDownIdx = i;
    if ((alt[i] || 0) > (alt[highestIdx] || 0)) highestIdx = i;
    if ((hr[i] || 0) > (hr[maxHrIdx] || 0)) maxHrIdx = i;
  }
  return {
    run_summary: {
      id: runData.id,
      name: runData.name,
      date: runData.date,
      distance_km: runData.distance_km,
      elev_gain_m: runData.elev_gain_m,
      moving: runData.moving,
      pace: runData.pace,
      avg_hr: runData.avg_hr,
      max_hr: runData.max_hr,
      ...(runData.weather ? { weather: weatherLine(runData.weather) } : {}),
      points: n
    },
    ...(isHike(runData) ? { hike_stats: runData.hike || hikeStats(runData.streams) } : {}),
    terrain: {
      ...terrain,
      note: "grade_pct is measured over ~100 m of smoothed altitude; null means GPS dropped out there. GPS altitude is noisy, so trust terrain.class over any single grade value."
    },
    sample_policy: {
      source_points: n,
      sent_points: telemetry_points.length,
      sampling_step: step
    },
    telemetry_points,
    notable_extremes: {
      highest_point: { idx: highestIdx, km: round1((dist[highestIdx] || 0) / 1000), altitude_m: round1(alt[highestIdx] || 0) },
      steepest_uphill: { idx: steepestUpIdx, km: round1((dist[steepestUpIdx] || 0) / 1000), grade_pct: tGrade[steepestUpIdx] || 0 },
      steepest_downhill: { idx: steepestDownIdx, km: round1((dist[steepestDownIdx] || 0) / 1000), grade_pct: tGrade[steepestDownIdx] || 0 },
      fastest_split: { idx: fastestIdx, km: round1((dist[fastestIdx] || 0) / 1000), pace: vel[fastestIdx] > 0.3 ? paceStr(vel[fastestIdx]) : null },
      max_hr_point: hr[maxHrIdx] > 30 ? { idx: maxHrIdx, km: round1((dist[maxHrIdx] || 0) / 1000), hr: Math.round(hr[maxHrIdx]) } : null
    }
  };
}
function inferWaypointType(waypoint, runData) {
  const text = `${pickLocalized(waypoint.title, "en")} ${pickLocalized(waypoint.tip, "en")}`.toLowerCase();
  const idx = waypoint.idx || 0;
  const lastIdx = (runData.streams?.dist?.length || 1) - 1;
  const grade = terrainProfile(runData.streams).grade[idx] || 0;
  if (idx === 0 || idx === lastIdx) return "neutral";
  if (text.includes("drop") || text.includes("descent") || grade <= -8) return "critical";
  if (text.includes("summit") || text.includes("push") || text.includes("surge") || text.includes("fast")) return "target";
  if (text.includes("fatigue") || text.includes("fade") || text.includes("heart") || grade >= 8) return "warning";
  return "neutral";
}
// The LLM decides how many moments a run deserves; we only enforce a sane range.
const MIN_WAYPOINTS = 1;
const MAX_WAYPOINTS = 15;
function normalizeWaypoints(raw, runData) {
  if (!raw || !Array.isArray(raw.waypoints)) return null;
  const maxIdx = (runData.streams?.dist?.length || 1) - 1;
  const used = new Set();
  const normalized = raw.waypoints.map((w, index) => {
    if (!w || typeof w !== "object") return null;
    const idx = clamp(Math.round(Number(w.idx) || 0), 0, maxIdx);
    if (used.has(idx)) return null; // duplicate moment
    const title = typeof w.title === "object" ? localText(w.title.en || "", w.title.zh || "") : localText(String(w.title || `Moment ${index + 1}`), String(w.title || `时刻 ${index + 1}`));
    const tip = typeof w.tip === "object" ? localText(w.tip.en || "", w.tip.zh || "") : localText(String(w.tip || ""), String(w.tip || ""));
    if (!tip.en && !tip.zh) return null;
    used.add(idx);
    return {
      idx,
      type: ["neutral", "warning", "target", "critical"].includes(w.type) ? w.type : inferWaypointType({ idx, title, tip }, runData),
      title,
      tip
    };
  }).filter(Boolean).slice(0, MAX_WAYPOINTS).sort((a, b) => a.idx - b.idx);
  if (normalized.length < MIN_WAYPOINTS) return null;
  return normalized;
}
function finalizeWaypoints(waypoints, runData) {
  const { dist = [], alt = [], hr = [], vel = [] } = runData.streams || {};
  return waypoints.map(w => {
    const i = clamp(w.idx, 0, dist.length - 1);
    const km = round1((dist[i] || 0) / 1000);
    const hrVal = hr[i] > 30 ? hr[i] : null;
    const meters = Math.round(alt[i] || 0);
    const pace = paceStr(vel[i]);
    let subEn = `${km} km`;
    let subZh = `${km} 公里`;
    if (meters && Math.abs(meters - Math.round(alt[0] || 0)) > 10) {
      subEn += ` · ${meters} m`;
      subZh += ` · ${meters} 米`;
    }
    return {
      idx: i,
      type: w.type || "neutral",
      title: {
        en: pickLocalized(w.title, "en"),
        zh: pickLocalized(w.title, "zh")
      },
      subText: {
        en: subEn,
        zh: subZh
      },
      tip: {
        en: pickLocalized(w.tip, "en"),
        zh: pickLocalized(w.tip, "zh")
      },
      metrics: {
        hr: hrVal,
        pace
      }
    };
  }).sort((a, b) => a.idx - b.idx);
}
function emergencyFallbackWaypoints(runData, recentRuns) {
  const { dist = [], alt = [], hr = [], vel = [] } = runData.streams || {};
  const grade = terrainProfile(runData.streams).grade;
  const n = dist.length;
  if (!n) return null;
  const rand = seededRandom(runData.id || n);
  const history = buildRecentHistory(recentRuns);
  const hasHR = hr.some(v => v > 30);
  const paceNow = paceSeconds(runData.pace);
  const histPace = paceSeconds(history.avg_pace);
  // Scale with the run: ~1 pin per 1.5 km plus 1 per 150 m of climbing, 3 to 12.
  const windows = clamp(
    Math.round((runData.distance_km || 0) / 1.5 + (runData.elev_gain_m || 0) / 150),
    3, Math.min(12, n)
  );
  const candidatePool = [];
  for (let s = 0; s < windows; s++) {
    const start = Math.floor((s * n) / windows);
    const end = Math.max(start, Math.min(n - 1, Math.floor(((s + 1) * n) / windows) - 1));
    const span = Math.max(1, end - start);
    const idx = clamp(start + Math.floor(rand() * span), start, end);
    const km = round1((dist[idx] || 0) / 1000);
    const hrVal = hr[idx] > 30 ? Math.round(hr[idx]) : null;
    const pace = vel[idx] > 0.3 ? paceStr(vel[idx]) : "walk";
    const gradeVal = round1(grade[idx] || 0);
    const altVal = Math.round(alt[idx] || 0);
    const relativePace = histPace && paceNow
      ? (paceNow < histPace ? "quicker than recent baseline overall" : paceNow > histPace ? "easier than recent baseline overall" : "close to recent baseline overall")
      : null;
    let type = "neutral";
    if (gradeVal <= -8) type = "critical";
    else if (gradeVal >= 8 || (hrVal != null && runData.max_hr && hrVal >= runData.max_hr - 3)) type = "warning";
    else if (pace !== "walk" && vel[idx] >= Math.max(...vel)) type = "target";
    let en = `At ${km}km, the run is moving through ${altVal}m with ${pace}/km pace`;
    let zh = `在 ${km} 公里处，路线来到 ${altVal} 米，当前配速约 ${pace}/公里`;
    if (hrVal != null) {
      en += ` and HR ${hrVal}`;
      zh += `，心率 ${hrVal}`;
    }
    en += `.`;
    zh += `。`;
    if (gradeVal >= 8) {
      en += ` This stretch tilts up at ${gradeVal}%, so the effort is more about force than flow.`;
      zh += ` 这一段上扬到 ${gradeVal}% ，更考验力量而不是流畅节奏。`;
    } else if (gradeVal <= -8) {
      en += ` The downhill angle hits ${gradeVal}%, so control matters more than chasing free speed.`;
      zh += ` 这一段下坡来到 ${gradeVal}% ，控制重心比盲目追速度更重要。`;
    } else {
      en += ` This is a usable snapshot of how the run is evolving mid-route.`;
      zh += ` 这是观察整次跑步如何演变的一个有效切面。`;
    }
    if (relativePace) {
      en += ` The full run looks ${relativePace}.`;
      zh += ` 从全程看，这次与近期基线相比${paceNow < histPace ? "更快" : paceNow > histPace ? "更轻松" : "比较接近"}。`;
    }
    candidatePool.push({
      idx,
      type,
      title: localText(`Moment ${s + 1}`, `节点 ${s + 1}`),
      tip: localText(en, zh)
    });
  }
  return finalizeWaypoints(candidatePool, runData);
}
// Races still ahead on the day of the activity, from the same list the site uses.
function upcomingRaces(date) {
  try {
    const box = { window: {} };
    require("vm").runInNewContext(fs.readFileSync(path.join(ROOT_DIR, "assets", "roadbooks.js"), "utf8"), box);
    return box.window.RWC_ROADBOOKS.filter(r => r.gain > 0 && r.date > String(date).slice(0, 10))
      .map(r => ({ name: r.name, date: r.date, km: r.km, climb_m: r.gain, ...(r.fuel ? { planned_fuel_stops: r.fuel } : {}) }));
  } catch { return []; }
}
// Template pins for a hike when the AI coach is unavailable: steepest climbing, summit, way down.
function hikeFallbackWaypoints(runData) {
  const { dist = [], hr = [] } = runData.streams || {};
  const h = runData.hike || hikeStats(runData.streams);
  if (!dist.length || !h) return null;
  const at = km => { const i = dist.findIndex(d => d >= km * 1000); return i < 0 ? dist.length - 1 : i; };
  const hrAt = i => (hr[i] > 30 ? Math.round(hr[i]) : null);
  const pins = [];
  const climb = h.splits_500m.filter(s => s.up_m >= 20).sort((a, b) => b.up_m - a.up_m)[0];
  if (climb) {
    const i = at(climb.from_km + 0.25);
    pins.push({ idx: i, type: "warning", title: localText("Biggest climb", "爬升最集中的一段"), tip: localText(
      `This half kilometre gained ${climb.up_m} m in ${climb.min} min${climb.hr ? ` at HR ${climb.hr}` : ""}. Short steps and a steady breathing rhythm keep the effort even.`,
      `这半公里爬升 ${climb.up_m} 米，用时 ${climb.min} 分钟${climb.hr ? `，平均心率 ${climb.hr}` : ""}。小步幅、稳定呼吸，让用力保持均匀。`) });
  }
  if (h.up.vert_m >= 20) pins.push({ idx: h.summit.idx, type: "target", title: localText("High point", "最高点"), tip: localText(
    `${h.summit.m} m after ${h.summit.min} min${h.up.rate_mh ? `, climbing at about ${h.up.rate_mh} m per hour` : ""}${hrAt(h.summit.idx) ? `, HR ${hrAt(h.summit.idx)}` : ""}.`,
    `${h.summit.min} 分钟后到达 ${h.summit.m} 米${h.up.rate_mh ? `，爬升速度约每小时 ${h.up.rate_mh} 米` : ""}${hrAt(h.summit.idx) ? `，心率 ${hrAt(h.summit.idx)}` : ""}。`) });
  const drop = h.splits_500m.filter(s => s.down_m >= 20).sort((a, b) => b.down_m - a.down_m)[0];
  if (drop) pins.push({ idx: at(drop.from_km + 0.25), type: "critical", title: localText("Steepest way down", "下降最集中的一段"), tip: localText(
    `${drop.down_m} m down in half a kilometre${drop.hr ? ` at HR ${drop.hr}` : ""}. The quads do the braking here, so expect any soreness to come from this part.`,
    `半公里下降 ${drop.down_m} 米${drop.hr ? `，平均心率 ${drop.hr}` : ""}。这里股四头肌一直在刹车，之后如果酸痛，多半来自这一段。`) });
  if (!pins.length) pins.push({ idx: dist.length - 1, type: "neutral", title: localText("Easy time on feet", "轻松徒步"), tip: localText(
    `${runData.distance_km} km on gentle ground: low-stress time on feet.`, `${runData.distance_km} 公里平缓路线，低强度的步行积累。`) });
  return finalizeWaypoints(pins, runData);
}
function extractMessageText(message) {
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) {
    return message.content
      .map(part => {
        if (typeof part === "string") return part;
        if (part && typeof part.text === "string") return part.text;
        return "";
      })
      .join("\n");
  }
  return "";
}
// Fallback pins are a degraded mode; say so loudly (and as a GitHub Actions
// annotation) instead of failing silently.
function warnFallback(reason) {
  console.error(`WARNING: using fallback waypoints: ${reason}`);
  if (process.env.GITHUB_ACTIONS) console.log(`::warning title=AI coach fallback::${reason}`);
}
let warnedMissingKey = false;
// Returns { waypoints } on success, { error } with a short reason otherwise.
function callLLM(system, user) {
  if (llm.provider === "anthropic") {
    return fetch(llm.url, {
      method: "POST",
      headers: { ...llm.headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: llm.model,
        max_tokens: 16000,
        system,
        messages: [{ role: "user", content: user }]
      })
    });
  }
  return fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${llm.key}`,
      "Content-Type": "application/json",
      "HTTP-Referer": "https://sharkroman.github.io/runwithclaude",
      "X-Title": "Run With Claude"
    },
    body: JSON.stringify({
      model: llm.model,
      temperature: 1,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: system },
        { role: "user", content: user }
      ]
    })
  });
}
// Anthropic returns content blocks (thinking + text); keep only the text.
// A refusal or max_tokens stop yields no usable JSON, so log it and return "".
function llmResponseText(data) {
  if (llm.provider === "anthropic") {
    if (data?.stop_reason && data.stop_reason !== "end_turn") {
      console.error(`LLM stop_reason: ${data.stop_reason}`);
      if (data.stop_reason === "refusal") return "";
    }
    return (data?.content || []).filter(b => b.type === "text").map(b => b.text).join("\n");
  }
  return extractMessageText(data?.choices?.[0]?.message);
}
const hrZone = h => (h > 30 ? (h <= 120 ? "Z1" : h <= 150 ? "Z2" : h <= 165 ? "Z3" : h <= 179 ? "Z4" : "Z5") : null);
const dayGap = (a, b) => Math.round((Date.parse(String(a).slice(0, 10)) - Date.parse(String(b).slice(0, 10))) / 864e5);
async function generateLLMWaypoints(runData, recentRuns, otherRecent = []) {
  const hike = isHike(runData);
  // Short hikes have few distinct moments: 3 pins up to 2 km, then about one more per 2 km.
  const maxPins = hike ? clamp(2 + Math.ceil((runData.distance_km || 0) / 2), 3, 10) : MAX_WAYPOINTS;
  if (!llm.key) {
    if (!warnedMissingKey) warnFallback("No BEDROCK_API_KEY, ANTHROPIC_API_KEY or OPENROUTER_API_KEY is set, so the AI coach is skipped");
    warnedMissingKey = true;
    return { error: "missing_api_key" };
  }
  let error = "unknown";
  const current_run = buildLLMRunContext(runData);
  if (hike && current_run) for (const pt of current_run.telemetry_points) pt.hr_zone = hrZone(pt.hr);
  const context = {
    current_run,
    // Same activity type only: hikes and runs must not share pace or heart-rate baselines.
    recent_history: buildRecentHistory(recentRuns),
    ...(otherRecent.length ? { [hike ? "runs_in_previous_14_days" : "hikes_in_previous_14_days"]: otherRecent.map(r => ({
      name: r.name, date: r.date, days_before: dayGap(runData.date, r.date), distance_km: r.distance_km, elev_gain_m: r.elev_gain_m, moving: r.moving, avg_hr: r.avg_hr, max_hr: r.max_hr
    })) } : {}),
    ...(hike ? { run_count_previous_14_days: otherRecent.length } : { run_patterns: runPatterns(runData), previous_run_patterns: patternHistory(recentRuns) }),
    upcoming_races: upcomingRaces(runData.date),
    instructions: {
      waypoint_count: `your choice, between ${MIN_WAYPOINTS} and ${maxPins}`,
      rule: hike ? "Pick the moments that explain how this hike went and what to do next time. Every moment must say something the others don't." : "Pick as many moments as this run genuinely warrants after comparing it with recent history: a short, steady, familiar run may need only 2-3; a long or eventful run (big climbs, pace or heart-rate shifts, a new route, a fade, a breakthrough) may need many more. Every moment must say something the others don't. Do NOT default to start, finish, summit, max HR, fastest split, or steepest grade unless they are genuinely the most interesting moments in this specific run.",
      output_schema: {
        waypoints: [
          {
            idx: "integer index from the original run stream",
            type: "one of neutral|warning|target|critical",
            title: { en: "short English title", zh: "short Chinese title" },
            tip: { en: "1-2 sentence English coaching note", zh: "1-2 sentence Chinese coaching note" }
          }
        ]
      }
    }
  };
  const hikePrompt = [
    "You are an experienced mountain-hiking and trail-running coach writing annotations for a single HIKE by someone who also trains for trail races.",
    `Decide how many moments this hike deserves (${MIN_WAYPOINTS} to ${maxPins}, never more). Fewer, sharper notes beat padding; merge neighbouring moments that make the same point.`,
    "Judge it as a hike: climbing rate (hike_stats.up.rate_mh, metres climbed per hour), how heart rate responds to the grade and recovers at rests, how evenly the climb was paced, and descent control and leg load.",
    "Walking pace, slow km splits and stops are normal. Never call them slow, a fade or a loss of fitness, never quote pace per km, and do not give running-form cues such as running cadence, turnover or surges.",
    "Useful advice covers short steps and rhythm on steep ground, keeping the climb conversational, controlled foot placement and quad load on the way down, and food, water, heat or poles when the data supports it.",
    "Use runs_in_previous_14_days only to judge fatigue and what to do next; for how many, quote run_count_previous_14_days. Check any distance or average grade you state against telemetry km and altitude. Do not compare hike heart rate or speed with runs. If recent_history.count is 0, do not claim a trend across hikes.",
    "If upcoming_races has a hilly race, at most one note may say how this hike helps or what to change next time for it; name the race and stay realistic about the size difference.",
    "Refer to it as a hike (徒步), never a run (跑步). Titles should sound bespoke to this hike.",
    "Each note must cite what the telemetry shows around that point. grade_pct is smoothed; altitude blips next to GPS dropouts are noise. Do not invent trail surface or scenery.",
    WEATHER_RULE,
    "This athlete's heart-rate zones: Z1 up to 120, Z2 121-150, Z3 151-165, Z4 166-179, Z5 180+. Take zones only from hr_zone, never your own estimate. Z2 is comfortable, so do not call it a spike, redlining or too hard.",
    "Heart rate in the first few minutes is only the warm-up; do not read anything into it. hike_stats.rest_min is the total standing time over the whole hike, not a stop at the summit.",
    "Never mention idx, field names or raw elapsed seconds. Copy race names exactly: upcoming_races.name.en in English text, name.zh in Chinese text. Do not prescribe a weekly training plan, medical judgements about the heart, or scrambling technique.",
    "Elapsed seconds are time since the start, not clock time.",
    "Return valid JSON only, in instructions.output_schema."
  ].join(" ");
  const prompt = hike ? hikePrompt : [
    "You are writing elite running-coach annotations for a single run.",
    "Use the run telemetry and recent history provided.",
    `Decide how many moments this run deserves (${MIN_WAYPOINTS} to ${MAX_WAYPOINTS}) by interpreting it against the recent history, then choose that many from anywhere in the run.`,
    "Fewer, sharper notes beat padding: never add a moment just to reach a number.",
    "Avoid repeated template titles such as First Impression, Stress Marker, Climb Bite, High Point, Gravity Test, Release Point, or Closing Note.",
    "Do not force generic categories like start, finish, summit, max HR, fastest split, or steepest grade unless they are truly the most interesting points in this specific run.",
    "Each title should sound bespoke to this run.",
    "Each note should reference what is happening around that point in the telemetry.",
    "Describe terrain only from current_run.terrain and grade_pct: if terrain.class is flat, call it a flat run and do not write about climbs, ramps, scrambles or descents; a short altitude or grade blip next to a GPS dropout is sensor noise, not a hill.",
    "Elapsed seconds in telemetry are run time, not clock time; quote durations and km, not timestamps.",
    "If hikes_in_previous_14_days is present, use it only as extra leg load and climbing, never as a pace baseline.",
    WEATHER_RULE,
    ...PATTERN_RULES,
    "Return valid JSON only."
  ].join(" ");
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await callLLM(prompt, JSON.stringify(context));
      if (!res.ok) {
        const err = await res.text();
        console.error(`LLM waypoint HTTP ${res.status} (attempt ${attempt}): ${err.slice(0, 300)}`);
        error = `http_${res.status}`;
      } else {
        const data = await res.json();
        const text = llmResponseText(data);
        const parsed = parseJsonBlock(text);
        const normalized = normalizeWaypoints(parsed, runData);
        if (hike && normalized && normalized.length > maxPins) {
          console.error(`LLM returned ${normalized.length} pins, max ${maxPins} (attempt ${attempt})`);
          error = "too_many_pins";
          if (attempt < 2) continue;
          normalized.length = maxPins;
        }
        if (normalized) return { waypoints: finalizeWaypoints(normalized, runData) };
        console.error(`LLM waypoint parse failed (attempt ${attempt})`);
        error = "parse_failed";
      }
    } catch (err) {
      console.error(`LLM waypoint fetch error (attempt ${attempt}): ${err.message}`);
      error = "fetch_error";
    }
  }
  warnFallback(`${llm.label} call failed for run ${runData.id} (${error})`);
  return { error };
}
async function generateWaypointBundle(runData, recentRuns, otherRecent = []) {
  const result = await generateLLMWaypoints(runData, recentRuns, otherRecent);
  const llmWaypoints = result.waypoints;
  if (llmWaypoints) {
    return {
      waypoints: llmWaypoints,
      ai_tips: llmWaypoints.map(w => w.tip),
      ai_generation: {
        mode: "llm",
        model: llm.model,
        history_count: recentRuns.length
      }
    };
  }
  const fallback = isHike(runData) ? hikeFallbackWaypoints(runData) : emergencyFallbackWaypoints(runData, recentRuns);
  if (!fallback) return null;
  return {
    waypoints: fallback,
    ai_tips: fallback.map(w => w.tip),
    ai_generation: {
      mode: "emergency_fallback",
      fallback_reason: result.error,
      history_count: recentRuns.length
    }
  };
}
function loadRunById(id) {
  const file = path.join(OUT_DIR, `${id}.json`);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}
// Earlier activities of the same type (hike or run), newest first.
function loadRecentRuns(indexData, targetDate, currentId, limit = 8, hike = false, maxDays = Infinity) {
  const date = tryParseDate(targetDate);
  if (!date) return [];
  return indexData
    .filter(r => r.id !== currentId && tryParseDate(r.date) && tryParseDate(r.date) < date
      && isHike(r) === hike && date - tryParseDate(r.date) <= maxDays * 864e5)
    .sort((a, b) => tryParseDate(b.date) - tryParseDate(a.date))
    .slice(0, limit)
    .map(r => loadRunById(r.id))
    .filter(Boolean);
}
async function regenTips(onlyId = null) {
  const indexPath = path.join(OUT_DIR, "index.json");
  const indexData = fs.existsSync(indexPath) ? JSON.parse(fs.readFileSync(indexPath, "utf8")) : [];
  const files = fs.readdirSync(OUT_DIR).filter(f => /^\d+\.json$/.test(f));
  let updated = 0, skipped = 0;
  for (const f of files) {
    if (onlyId && f !== `${onlyId}.json`) continue;
    const p = path.join(OUT_DIR, f);
    const runData = JSON.parse(fs.readFileSync(p, "utf8"));
    if (!runData.streams || !runData.streams.location || !runData.streams.location.length) {
      skipped++;
      continue;
    }
    const hike = isHike(runData);
    const recentRuns = loadRecentRuns(indexData, runData.date, runData.id, 8, hike);
    const otherRecent = loadRecentRuns(indexData, runData.date, runData.id, 20, !hike, 14);
    const bundle = await generateWaypointBundle(runData, recentRuns, otherRecent);
    if (!bundle) {
      skipped++;
      continue;
    }
    runData.meta = runData.meta || {};
    runData.meta.waypoints = bundle.waypoints;
    runData.meta.ai_tips = bundle.ai_tips;
    runData.meta.ai_generation = bundle.ai_generation;
    fs.writeFileSync(p, JSON.stringify(runData));
    updated++;
    console.log(`AI bundle refreshed for ${runData.id} (${bundle.ai_generation.mode})`);
  }
  console.log(`regenTips: updated=${updated} skipped=${skipped}`);
}
async function main() {
  // Accept specific activity ID from command line, otherwise fetch recent
  const args = process.argv.slice(2);

  if (args[0] === "tips" || (args[0] || "").startsWith("tips:")) {
    const onlyId = args[0].includes(":") ? args[0].split(":")[1] : null;
    await regenTips(onlyId);
    return;
  }

  const token = await getAccessToken();
  console.log("Got access token");

  let activities = [];
  
  if (args.length > 0 && args[0] !== 'all') {
    const act = await stravaGet(`https://www.strava.com/api/v3/activities/${args[0]}`, token);
    if(act) activities.push(act);
  } else {
    activities = await stravaGet("https://www.strava.com/api/v3/athlete/activities?per_page=10", token);
  }
  
  const runs = activities.filter(a => a.type === "Run" || a.type === "TrailRun" || isHike(a));
  console.log(`Found ${runs.length} runs/hikes to process`);
  
  if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });

  let indexData = [];
  const indexPath = path.join(OUT_DIR, "index.json");
  if(fs.existsSync(indexPath)) {
    indexData = JSON.parse(fs.readFileSync(indexPath, "utf8"));
  }

  const newIds = [];
  for (const act of runs) {
    const id = act.id;
    const outPath = path.join(OUT_DIR, `${id}.json`);
    const isNew = !fs.existsSync(outPath);
    
    // If it's a webhook trigger, we WANT to process it even if it exists.
    // If we're just syncing, we skip. But we will always fetch streams if we passed an explicit ID.
    if (fs.existsSync(outPath) && args.length === 0) {
      continue;
    }
    
    console.log(`Fetching run: ${id} - ${act.name}...`);
    
    try {
      const detail = await stravaGet(`https://www.strava.com/api/v3/activities/${id}`, token);
      const keys = "latlng,heartrate,altitude,distance,velocity_smooth,time,grade_smooth";
      const streams = await stravaGet(`https://www.strava.com/api/v3/activities/${id}/streams?keys=${keys}&key_by_type=false&resolution=high&series_type=distance`, token);
      
      if(!streams) {
        console.log(`No streams found for ${id}, skipping.`);
        continue;
      }
      
      const runData = buildRun(detail || act, streams);
      if(runData.streams.location.length === 0) continue;
      // Before the coach notes, so they can take heat, humidity and wind into account.
      try { const w = await weatherFor(runData); if (w) runData.weather = w; }
      catch (e) { console.warn(`Weather lookup failed for ${id}: ${e.message}`); }

      const hike = isHike(runData);
      const recentRuns = loadRecentRuns(indexData, runData.date, runData.id, 8, hike);
      const otherRecent = loadRecentRuns(indexData, runData.date, runData.id, 20, !hike, 14);
      const bundle = await generateWaypointBundle(runData, recentRuns, otherRecent);
      if (bundle) {
        runData.meta = runData.meta || {};
        runData.meta.waypoints = bundle.waypoints;
        runData.meta.ai_tips = bundle.ai_tips;
        runData.meta.ai_generation = bundle.ai_generation;
        console.log(`Generated AI waypoint bundle for ${id} (${bundle.ai_generation.mode})`);
      }
      
      if (!isNew) {
        // Keep what tools/enrich.js added (place, photos) when re-processing a saved run.
        try {
          const prev = JSON.parse(fs.readFileSync(outPath, "utf8"));
          for (const k of ["place", "photos", "photos_checked", "weather"]) if (prev[k] !== undefined && runData[k] === undefined) runData[k] = prev[k];
        } catch {}
      }
      fs.writeFileSync(outPath, JSON.stringify(runData));
      console.log(`Saved ${id}.json`);
      if (isNew) newIds.push(id);
      
      // Update index
      indexData = indexData.filter(x => x.id !== runData.id);
      indexData.push({
        id: runData.id,
        name: runData.name,
        date: runData.date,
        distance_km: runData.distance_km,
        ...(hike ? { sport: "Hike" } : {}),
        ...(runData.place ? { place: runData.place } : {}),
        ...(runData.photos?.length ? { photos: runData.photos.length } : {})
      });
    } catch(err) {
      console.error(`Error processing ${id}:`, err.message);
    }
  }
  
  indexData.sort((a, b) => new Date(b.date) - new Date(a.date));
  fs.writeFileSync(indexPath, JSON.stringify(indexData, null, 2));
  console.log(`Updated index.json`);
  // The workflow sends a coach report for each run saved for the first time.
  if (newIds.length) fs.writeFileSync(path.join(ROOT_DIR, ".new-runs"), newIds.join("\n") + "\n");
}

if (require.main === module) main().catch(e => { console.error(e); process.exit(1); });
module.exports = { buildRun, buildLLMRunContext, hikeFallbackWaypoints, loadRecentRuns, upcomingRaces, generateWaypointBundle };
