// Shared weather labels for the dashboard and the atlas (data: `weather` in run files, see tools/weather.js).
(function () {
  const KINDS = [ // highest WMO code covered, icon, zh, en
    [0, "☀️", "晴", "Clear"], [2, "🌤️", "少云", "Partly cloudy"], [3, "☁️", "阴", "Overcast"], [48, "🌫️", "雾", "Fog"],
    [57, "🌦️", "毛毛雨", "Drizzle"], [67, "🌧️", "雨", "Rain"], [77, "🌨️", "雪", "Snow"], [82, "🌧️", "阵雨", "Showers"],
    [86, "🌨️", "阵雪", "Snow showers"], [99, "⛈️", "雷雨", "Thunderstorm"]
  ];
  const DIRS = { zh: ["北", "东北", "东", "东南", "南", "西南", "西", "西北"], en: ["N", "NE", "E", "SE", "S", "SW", "W", "NW"] };
  const kind = (code, lang) => { const k = KINDS.find(x => code <= x[0]) || KINDS[2]; return { icon: k[1], text: lang === "zh" ? k[2] : k[3] }; };
  const dir = (deg, lang) => DIRS[lang === "zh" ? "zh" : "en"][Math.round(deg / 45) % 8];
  const wind = (w, lang) => lang === "zh" ? `${dir(w.wind_from, lang)}风 ${w.wind} km/h` : `${w.wind} km/h ${dir(w.wind_from, lang)}`;
  const short = (w, lang) => `${kind(w.code, lang).icon} ${Math.round(w.temp)}°C · 💧${w.humidity}% · ${wind(w, lang)}`;
  window.RWC_WEATHER = { kind, dir, wind, short };
})();
