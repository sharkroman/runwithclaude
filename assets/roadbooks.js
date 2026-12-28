// Single source of truth for race/route roadbooks (races/<slug>/). Used by the dashboard
// (race card + roadbook dropdown), the run coach (fuel = planned stops, from each roadbook), every roadbook page's switcher and the world map (ll = [lat, lng]).
window.RWC_ROADBOOKS = [
  { slug: "mogan-20k-2027", ll: [30.61, 119.90], km: 22.8, gain: 1130, date: "2027-04-10",
    fuel: "Gel 1 at about 40 min, before the first top (km 5.6); gel 2 plus big sips at the foot of the 518 m wall (km 8.2), then hike; gel 3 at the high point (km 11.9), easy jog 2-3 min; check water and refill at an aid station near km 14.9; gel 4 at km 18 on the long descent. Carry 1 L, drink 400-600 ml/h.",
    // date TBC: 2026 edition was Apr 10–12
    name: { en: "Mogan 20K · UTMB", zh: "莫干山 20K · UTMB" },
    place: { en: "Deqing, Zhejiang · spring 2027 (date TBC)", zh: "浙江德清 · 2027 春季（日期待定）" } },
  { slug: "kaga-spa-20k-2027", ll: [36.24, 136.42], km: 20.75, gain: 649, date: "2027-06-19",
    fuel: "Gel 1 and refill at AS8 (km 6.3); gel 2 at km 11; refill, salt and food at AS10 (km 13.3, cut-off 12:40); gel 3 at km 15.5 before the last climb.",
    name: { en: "Kaga Spa 20K · UTMB", zh: "加贺温泉 20K · UTMB" },
    place: { en: "Kaga Onsen, Ishikawa, Japan · Jun 19", zh: "日本石川县加贺温泉 · 6月19日" } },
  { slug: "goleta-courtyard-8k", ll: [34.43, -119.87], km: 8, gain: 0, date: "2026-11-21",
    name: { en: "Courtyard 8K", zh: "Courtyard 8K" },
    place: { en: "Goleta, Santa Barbara · Nov 21", zh: "圣巴巴拉 Goleta · 11月21日" } },
  { slug: "catalina-10k-2026-11-14", ll: [33.34, -118.33], km: 10, gain: 213, date: "2026-11-14",
    name: { en: "Catalina 10K", zh: "Catalina 10K" },
    place: { en: "Avalon, Catalina Island · Nov 14", zh: "加州 Catalina 岛 Avalon · 11月14日" } }
];
window.RWC_mountRoadbookSwitcher = function (nav, current, getLang) {
  const sel = document.createElement("select");
  sel.setAttribute("aria-label", "Roadbooks / 路书");
  sel.style.cssText = "max-width:210px;padding:5px 8px;border:1px solid var(--line);border-radius:4px;background:var(--panel,#fff);color:var(--ink,#1a1a1a);font:inherit;font-size:11px;min-height:32px;cursor:pointer";
  const render = () => {
    const zh = getLang() === "zh";
    sel.innerHTML = [...window.RWC_ROADBOOKS].sort((a, b) => b.date.localeCompare(a.date))
      .map(r => `<option value="${r.slug}"${r.slug === current ? " selected" : ""}>${r.date} · ${r.name[zh ? "zh" : "en"]}</option>`).join("");
  };
  sel.onchange = () => { location.href = "../" + sel.value + "/"; };
  render();
  nav.insertBefore(sel, nav.querySelector(".language-switch"));
  ["langEn", "langZh"].forEach(id => document.getElementById(id)?.addEventListener("click", () => setTimeout(render, 0)));
};
