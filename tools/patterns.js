// Facts the coach should not have to guess: early heart-rate spikes and breaks, measured the same way for every run.
const { isHike } = require("./hike");
const median = a => { const s = [...a].sort((x, y) => x - y); return s.length ? s[s.length >> 1] : null; };
const avg = a => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const paceText = v => { if (!(v > 0.5)) return null; const s = Math.round(1000 / v); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };

// One value per second, linearly interpolated.
function perSecond(st) {
  const { time = [], hr = [], dist = [] } = st || {};
  if (time.length < 60 || dist.length !== time.length) return null;
  const n = Math.floor(time[time.length - 1]) + 1, H = new Array(n), D = new Array(n);
  const hasHr = hr.length === time.length;
  for (let s = 0, i = 0; s < n; s++) {
    while (i < time.length - 2 && time[i + 1] < s) i++;
    const f = Math.min(1, Math.max(0, (s - time[i]) / ((time[i + 1] - time[i]) || 1)));
    H[s] = hasHr && hr[i] > 30 && hr[i + 1] > 30 ? hr[i] + (hr[i + 1] - hr[i]) * f : null;
    D[s] = dist[i] + (dist[i + 1] - dist[i]) * f;
  }
  return { n, H, D, speed: (a, b) => { a = Math.max(0, a); b = Math.min(n - 1, b); return b > a ? (D[b] - D[a]) / (b - a) : 0; } };
}

// Stretches 15+ bpm above the run's settled level. "likely_sensor": it ends (or starts) with a jump the heart does not
// make while pace is steady. "gradual": the rise and fall are slow enough to be real effort.
function hrSpikes(p) {
  const { n, H, speed } = p, run = [];
  for (let s = Math.min(600, Math.floor(n / 3)); s < n; s++) if (H[s] && speed(s - 10, s + 10) > 2) run.push(H[s]);
  const settled = median(run);
  if (!settled || run.length < 300) return { settled: null, spikes: [] };
  const segs = [];
  for (let s = 0; s < n; s++) {
    if (!(H[s] >= settled + 15)) continue;
    const last = segs[segs.length - 1];
    if (last && s - last[1] <= 20) last[1] = s; else segs.push([s, s]);
  }
  const spikes = segs.filter(([a, b]) => b - a >= 20).map(([a, b]) => {
    const jump = (from, to, w, sign) => { let m = 0, at = from;
      for (let s = Math.max(0, from); s <= Math.min(n - w - 1, to); s++) if (H[s] && H[s + w]) { const d = sign * (H[s + w] - H[s]); if (d > m) { m = d; at = s; } }
      return [m, at]; };
    const steady = s => { const v1 = speed(s - 30, s), v2 = speed(s, s + 30); return v1 > 2 && v2 > 2 && Math.abs(v2 / v1 - 1) < 0.2; };
    const [rise, ra] = jump(a - 20, b, 10, 1), [fall, fa] = jump(a, b + 5, 15, -1);
    const sensor = (fall >= 15 && steady(fa)) || (rise >= 18 && steady(ra));
    let peak = 0; for (let s = a; s <= b; s++) peak = Math.max(peak, H[s] || 0);
    return { from_min: +(a / 60).toFixed(1), to_min: +(b / 60).toFixed(1), from_km: +(p.D[a] / 1000).toFixed(1), to_km: +(p.D[b] / 1000).toFixed(1), peak: Math.round(peak),
      fastest_rise_10s: Math.round(rise), fastest_fall_15s: Math.round(fall), pace_during: paceText(speed(a, b)), verdict: sensor ? "likely_sensor" : "gradual", a, b };
  });
  return { settled: Math.round(settled), spikes };
}

// Breaks: 25+ s standing, or 60+ s of walking; what led to them and how the restart went.
function breaks(p, spikes) {
  const { n, H, D, speed } = p, out = [], bad = s => spikes.some(x => x.verdict === "likely_sensor" && s >= x.a - 5 && s <= x.b + 15);
  const hrAvg = (a, b) => { const v = []; for (let s = Math.max(0, a); s < Math.min(n, b); s++) if (H[s] && !bad(s)) v.push(H[s]); return v.length > 10 ? Math.round(avg(v)) : null; };
  const slow = s => speed(s - 10, s + 10) < 1.9;
  for (let s = 30; s < n; s++) {
    if (!slow(s)) continue;
    // A few running steps between two halves of the same stop do not end it.
    let e = s; for (let k = s; k < n && k - e <= 45; k++) if (slow(k)) e = k + 1;
    let still = 0; for (let k = s; k < e; k++) if (speed(k - 10, k + 10) < 0.6) still++;
    if ((still >= 25 || e - s >= 60) && e < n - 60) {
      const before = hrAvg(s - 60, s), early = hrAvg(s - 360, s - 240); let low = 999;
      for (let k = s; k < Math.min(n, e + 20); k++) if (H[k]) low = Math.min(low, H[k]);
      let back = null; if (before) for (let k = e; k < n; k++) if (H[k] >= before - 5) { back = +((k - e) / 60).toFixed(1); break; }
      out.push({ at_min: +(s / 60).toFixed(1), km: +(D[s] / 1000).toFixed(1), seconds: e - s, standing_seconds: still, hr_before: before, hr_low: low < 999 ? Math.round(low) : null,
        hr_change_in_5min_before: before && early ? before - early : null, minutes_to_regain_hr: back,
        pace_5min_before: paceText(speed(s - 300, s)), pace_5min_after: paceText(speed(e, e + 300)) });
    }
    s = e;
  }
  return out;
}

function runPatterns(run) {
  if (isHike(run)) return null;
  const p = perSecond(run.streams);
  if (!p) return null;
  const { settled, spikes } = hrSpikes(p), pauses = breaks(p, spikes);
  let top = 0;
  for (let s = 0; s < p.n; s++) if (p.H[s] > top && !spikes.some(x => x.verdict === "likely_sensor" && s >= x.a - 25 && s <= x.b + 30)) top = p.H[s];
  const long = pauses.find(x => x.standing_seconds >= 25 || x.seconds >= 120);
  return { settled_hr: settled, max_hr_without_sensor_spikes: top ? Math.round(top) : null,
    hr_spikes: spikes.map(({ a, b, ...x }) => x), breaks: pauses,
    first_break_min: long ? long.at_min : null, total_standing_seconds: pauses.reduce((t, x) => t + x.standing_seconds, 0), elapsed_min: Math.round(p.n / 60) };
}
module.exports = { runPatterns };
if (require.main === module) {
  const run = JSON.parse(require("fs").readFileSync(require("path").join(__dirname, "..", "runs", `${process.argv[2]}.json`), "utf8"));
  console.log(JSON.stringify(runPatterns(run), null, 1));
}
