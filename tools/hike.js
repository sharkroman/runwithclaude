// Hike-only numbers, shared by backfill.js (run files, coach prompt) and summary.js.
// Pace per km says little about a hike, so effort is described as metres climbed per hour.
const STEEP = 4;        // |grade| % over ~100 m that counts as climbing / descending
const REST_SPEED = 0.2; // m/s; slower than this counts as standing still

const isHike = r => /^hike$/i.test((r && (r.sport || r.sport_type || r.type)) || "");
const round = (v, d = 0) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);

function hikeStats(streams = {}) {
  const { dist = [], alt = [], time = [], hr = [] } = streams;
  const n = dist.length;
  if (n < 20 || alt.length !== n || time.length !== n) return null;
  // Median-smooth altitude, then take grade over ~100 m, so GPS jitter is not counted as climbing.
  const z = alt.map((_, i) => alt.slice(Math.max(0, i - 7), i + 8).sort((a, b) => a - b)).map(w => w[w.length >> 1]);
  const legs = { up: { s: 0, m: 0, z: 0 }, down: { s: 0, m: 0, z: 0 }, flat: { s: 0, m: 0, z: 0 } };
  let rest = 0;
  const splits = [];
  let cur = null;
  for (let i = 1, lo = 0, hi = 0; i < n; i++) {
    while (lo < i && dist[i] - dist[lo] > 50) lo++;
    while (hi < n - 1 && dist[hi + 1] - dist[i] <= 50) hi++;
    const dt = time[i] - time[i - 1], dm = dist[i] - dist[i - 1], dz = z[i] - z[i - 1];
    const span = dist[hi] - dist[lo];
    const grade = span > 20 ? ((z[hi] - z[lo]) / span) * 100 : 0;
    const k = Math.floor(dist[i] / 500);
    if (!cur || cur.k !== k) splits.push(cur = { k, s: 0, up: 0, down: 0, hrSum: 0, hrN: 0 });
    cur.s += dt; if (dz > 0) cur.up += dz; else cur.down -= dz;
    if (hr[i] > 30) { cur.hrSum += hr[i]; cur.hrN++; }
    if (dt <= 0) continue;
    if (dm / dt < REST_SPEED) { rest += dt; continue; }
    const leg = legs[grade >= STEEP ? "up" : grade <= -STEEP ? "down" : "flat"];
    leg.s += dt; leg.m += dm; leg.z += dz;
  }
  let top = 0;
  for (let i = 1; i < n; i++) if (z[i] > z[top]) top = i;
  const out = l => ({ min: round(l.s / 60), km: round(l.m / 1000, 1), vert_m: Math.abs(round(l.z)),
    // Under 3 minutes the rate is mostly noise.
    rate_mh: l.s >= 180 ? Math.abs(Math.round(l.z / (l.s / 3600))) : null });
  return {
    up: out(legs.up), down: out(legs.down), flat: { min: round(legs.flat.s / 60), km: round(legs.flat.m / 1000, 1) },
    rest_min: round(rest / 60),
    summit: { idx: top, m: round(alt[top]), km: round(dist[top] / 1000, 2), min: round(time[top] / 60) },
    splits_500m: splits.map(s => ({ from_km: s.k / 2, min: round(s.s / 60, 1), up_m: round(s.up), down_m: round(s.down),
      hr: s.hrN ? Math.round(s.hrSum / s.hrN) : null }))
  };
}
module.exports = { isHike, hikeStats };
