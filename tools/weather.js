// Weather during an activity, from Open-Meteo's historical forecast archive (no key; modelled grid data
// of a few km, not a station reading). Stored as `weather` in run files:
//   temp, feels, dew (°C), humidity (%), wind, gust (km/h), wind_from (degrees), rain (mm), code (WMO), source, final
// Values are averaged over the activity (gust = max, rain = total). `final` is false until the run is 2 days old:
// the newest hours are still forecasts, so enrich.js fetches those runs once more.
const HOURLY = ["temperature_2m", "apparent_temperature", "dew_point_2m", "relative_humidity_2m", "wind_speed_10m",
  "wind_gusts_10m", "wind_direction_10m", "precipitation", "weather_code"];
const SETTLE_DAYS = 2;
const round = (v, d = 0) => Math.round(v * 10 ** d) / 10 ** d;
// Run dates are local wall-clock strings; treat them as UTC so only differences matter.
const wall = s => Date.parse(`${String(s).replace(" ", "T")}:00Z`);
const day = ms => new Date(ms).toISOString().slice(0, 10);

function summariseHours(h, start, end) {
  const t = h.time.map(wall);
  const usable = i => i >= 0 && i < t.length && HOURLY.every(k => typeof h[k][i] === "number");
  // Sample every 5 minutes, interpolating between the hourly values.
  const sum = {}, wind = [0, 0];
  let n = 0, gust = 0, rain = 0;
  const codes = {};
  for (let x = start; x <= end; x += 3e5) {
    const i = Math.floor((x - t[0]) / 36e5), f = (x - t[i]) / 36e5;
    if (!usable(i) || !usable(i + 1)) return null;
    const at = k => h[k][i] * (1 - f) + h[k][i + 1] * f;
    for (const k of HOURLY.slice(0, 5)) sum[k] = (sum[k] || 0) + at(k);
    for (const [j, w] of [[i, 1 - f], [i + 1, f]]) {
      const a = h.wind_direction_10m[j] * Math.PI / 180, v = h.wind_speed_10m[j] * w;
      wind[0] += Math.sin(a) * v; wind[1] += Math.cos(a) * v;
    }
    gust = Math.max(gust, at("wind_gusts_10m"));
    rain += h.precipitation[i + 1] / 12;               // hourly rain is the total of the hour before the stamp
    const c = h.weather_code[f < 0.5 ? i : i + 1];
    codes[c] = (codes[c] || 0) + 1;
    n++;
  }
  if (!n) return null;
  const mean = k => sum[k] / n;
  return {
    temp: round(mean("temperature_2m"), 1), feels: round(mean("apparent_temperature"), 1), dew: round(mean("dew_point_2m"), 1),
    humidity: round(mean("relative_humidity_2m")), wind: round(mean("wind_speed_10m")), gust: round(gust),
    wind_from: round((Math.atan2(wind[0], wind[1]) * 180 / Math.PI + 360) % 360) % 360,
    rain: round(rain, 1), code: +Object.entries(codes).sort((a, b) => b[1] - a[1])[0][0]
  };
}

const ageDays = run => (Date.now() - wall(run.date)) / 864e5;
// True when a run has no weather yet, or only the early forecast version and is now old enough to settle.
const needsWeather = run => !run.weather || (!run.weather.final && ageDays(run) >= SETTLE_DAYS + 1);

// Returns the weather object, or null when the run has no GPS start or the archive has no data. Throws on HTTP errors.
async function weatherFor(run) {
  const p = run.streams?.location?.find(q => q && q.length === 2), start = wall(run.date);
  if (!p || !Number.isFinite(start)) return null;
  const secs = run.streams.time?.at(-1) || 0, end = start + secs * 1000;
  const url = "https://historical-forecast-api.open-meteo.com/v1/forecast?" + new URLSearchParams({
    latitude: p[0].toFixed(2), longitude: p[1].toFixed(2),   // ~1 km: never send the exact start point
    start_date: day(start), end_date: day(end + 36e5), hourly: HOURLY.join(","), timezone: "auto"
  });
  const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`Open-Meteo ${res.status}`);
  const w = summariseHours((await res.json()).hourly, start, end);
  return w && { ...w, source: "open-meteo", final: ageDays(run) >= SETTLE_DAYS + 1 };
}

const compass = deg => ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][Math.round(deg / 45) % 8];
const weatherLine = w => w ? `${Math.round(w.temp)}°C (feels ${Math.round(w.feels)}°C), humidity ${w.humidity}%, dew point ${Math.round(w.dew)}°C, ` +
  `wind ${w.wind} km/h from ${compass(w.wind_from)}, gusts ${w.gust}${w.rain >= 0.1 ? `, rain ${w.rain} mm` : ""}` : null;

module.exports = { weatherFor, needsWeather, weatherLine, summariseHours };
