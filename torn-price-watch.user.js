// ==UserScript==
// @name         Torn Price Watch
// @namespace    https://github.com/LittleBigDev/torn-price-watch
// @version      2.32.0
// @description  Alerts when a watched item is listed under your max price, on the item market or in a bazaar, and finds bazaar flips under the walls of whole categories.
// @author       Workaround
// @license      MIT
// @match        https://www.torn.com/*
// @connect      api.torn.com
// @connect      weav3r.dev
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @grant        GM_notification
// @grant        GM_info
// @downloadURL  https://raw.githubusercontent.com/LittleBigDev/torn-price-watch/main/torn-price-watch.user.js
// @updateURL    https://raw.githubusercontent.com/LittleBigDev/torn-price-watch/main/torn-price-watch.user.js
// ==/UserScript==

(function () {
  "use strict";

  const LAUNCHER_ID = "price-watch-launcher";
  const VERSION = (() => { try { return GM_info.script.version; } catch { return ""; } })();
  const TICK_MS = 5000;             // how often each tab checks whether a poll is due
  const POLL_CHOICES = [30, 60, 120, 300];  // seconds, same choices as Stock Watch
  const SEEN_TTL_MS = 24 * 3600e3;  // a listing alerts once, then again only after a day out of sight
  const CATALOG_TTL_MS = 24 * 3600e3;  // market values move daily
  // Flipping: a wall is the cheapest bazaar listing holding at least WALL_FACTOR times the average stock of its
  // WALL_NEIGHBORS nearest listings, among listings under WALL_CAP x market value (above, it is parked stock)
  const WALL_FACTOR = 5, WALL_NEIGHBORS = 10, WALL_CAP = 1.05;
  const WALL_TTL_MS = 10 * 60e3;    // a wall holds by definition: refreshed every 10 min, a few items per check
  const WALLS_PER_CHECK = 3;
  const FLIP_TTL_MS = 2 * 60e3;     // listings under a wall are fetched again at least this often        // weav3r rate-limits (Cloudflare 1015): keep the calls per check low
  const TREND_TTL_MS = 24 * 3600e3; // market value trend over 7 days, from the daily item history
  const OBS_DAYS = 7;               // the opportunity log keeps a full week: weekdays and weekends differ
  // Risk read from the 7-day log: no signal on an item before OBS_MIN opportunities or RATE_MIN_H hours of wall watched
  const OBS_MIN = 5, RATE_MIN_H = 2;
  const SEG_GAP_MS = 3600e3;        // two wall points further apart than this: the tab was closed, no sale counted between them
  const WALL_DROP = 0.05, WALL_UNSTABLE = 2;  // a wall that fell by over 5% at least twice in 7 days is unstable
  const RESELL_SLOW_H = 6;          // reselling your units at the wall would take longer than this
  const IGNORED_H = 3;              // listings under the wall that stay this long: other flippers do not trust the wall
  const MV_OVER_SOFT = 1.02;        // an unstable wall over 102% of market value: one more risk (walls over WALL_CAP are ignored)
  const GAP_UNUSUAL = 0.05;         // a gap this far above the usual gap of the item: a bargain, or a wall about to fall

  const store = {
    get: (k, d) => { try { const v = GM_getValue(k); return v === undefined ? d : v; } catch { return d; } },
    set: (k, v) => { try { GM_setValue(k, v); } catch {} },
  };

  // ---------- watches: trigger price as % of market value, market value ± $, or a fixed price ----------

  const MODES = [["pct", "%", "Percent of market value (e.g. 95% of market)"],
    ["delta", "±$", "Market value plus or minus a dollar amount"], ["fixed", "$", "A fixed dollar price"]];
  const isMode = (m) => MODES.some(([k]) => k === m);
  // watches saved before 1.9 only have a fixed max
  const watches = () => store.get("items", []).map((i) => (isMode(i.mode) ? i : { id: i.id, name: i.name, mode: "fixed", value: i.max }));
  const marketValues = () => Object.fromEntries((store.get("catalog", null)?.items || []).map(([id, , v]) => [id, v]));
  // null when the price depends on a market value the API does not give: such a watch never alerts
  function priceOf(it, mv) {
    if (it.mode === "fixed") return it.value;
    if (!mv[it.id]) return null;
    return Math.round(it.mode === "pct" ? mv[it.id] * it.value / 100 : mv[it.id] + it.value);
  }
  // value of a mode that gives the same trigger price, so switching mode keeps the price
  function convert(it, mode, mv) {
    const p = priceOf(it, mv), v = mv[it.id];
    if (p == null || (mode !== "fixed" && !v)) return it.value;
    return mode === "fixed" ? p : mode === "pct" ? Math.round(p / v * 1000) / 10 : p - v;
  }
  const maxMap = () => { const mv = marketValues(); return Object.fromEntries(watches().map((i) => [i.id, priceOf(i, mv)])); };
  const validValue = (mode, v) => Number.isFinite(v) && (mode === "delta" || v > 0);

  // ---------- flipping: buy under a bazaar wall, resell just under it ----------

  // ban: items left out of flipping (not searched, not listed, no alert), [{ id, name }]
  const validBan = (b) => Array.isArray(b) && b.every((x) => Number.isInteger(x?.id) && typeof x.name === "string");
  // margin: minimum margin in % of the purchase price, against the reference resale (see resaleOf)
  const flipSettings = () => {
    const f = store.get("flip", {});
    return { cats: Array.isArray(f.cats) ? f.cats : [], margin: f.margin >= 0 ? f.margin : 5,
      show: f.show === "pct" ? "pct" : "delta", min: f.min >= 0 ? f.min : 10000, ban: validBan(f.ban) ? f.ban : [] };
  };
  // Reference resale: $1 under the wall, never over the market value (a wall over it is a seller nobody follows);
  // the market value when there is no wall
  const resaleOf = (wall, mv) => (wall ? Math.min(wall.price - 1, mv) : mv);
  // highest purchase price that leaves the minimum margin (included)
  const flipMax = (ref, f) => Math.floor(ref / (1 + f.margin / 100) + 1e-6);
  // the item market search: TornW3B Companion lists the bazaars above it
  const marketSearch = (id) => `https://www.torn.com/page.php?sid=ItemMarket#/market/view=search&itemID=${id}`;
  const catalogItems = () => store.get("catalog", null)?.items || [];
  // margin per unit at the reference resale: in $, or in % of the purchase price
  const resale = (o) => o.ref;
  const flipMargin = (o, f) => (f.show === "pct" ? (resale(o) - o.price) / o.price : resale(o) - o.price);
  const flipItems = (cats) => {
    const ban = new Set(flipSettings().ban.map((b) => b.id));
    return catalogItems().filter(([id, , mv, type]) => mv > 0 && cats.includes(type) && !ban.has(id));
  };

  // Listings sorted by price. null = market too thin (no listing stands out from its neighbours).
  // ponytail: a big new listing far under the wall becomes the wall at the next refresh; it alerts before that
  function findWall(listings, mv) {
    const L = listings.filter((l) => l.price <= mv * WALL_CAP).sort((a, b) => a.price - b.price);
    for (let r = 0; r < L.length; r++) {
      const near = [];
      for (let d = 1; near.length < WALL_NEIGHBORS && (r - d >= 0 || r + d < L.length); d++) {
        if (r - d >= 0) near.push(L[r - d].qty);
        if (r + d < L.length && near.length < WALL_NEIGHBORS) near.push(L[r + d].qty);
      }
      if (near.length < 3) return null;
      if (L[r].qty >= WALL_FACTOR * near.reduce((a, b) => a + b, 0) / near.length) return { price: L[r].price, qty: L[r].qty };
    }
    return null;
  }

  // ---------- network ----------

  // Cloudflare answers a rate limit with "error code: 1015" in plain text
  function parse(text, url) {
    try { return JSON.parse(text); } catch (e) {
      throw new Error(/1015/.test(text) ? `${new URL(url).host}: too many requests, retrying at the next check` : e.message);
    }
  }

  function getJSON(url) {
    if (typeof GM_xmlhttpRequest === "function") {
      return new Promise((resolve, reject) => GM_xmlhttpRequest({
        method: "GET", url, timeout: 20000,
        onload: (r) => { try { resolve(parse(r.responseText, url)); } catch (e) { reject(e); } },
        onerror: () => reject(new Error("network error")),
        ontimeout: () => reject(new Error("timeout")),
      }));
    }
    return fetch(url).then((r) => r.text()).then((s) => parse(s, url));
  }

  async function tornAPI(path) {
    const key = store.get("key", "");
    if (!key) throw new Error("no API key");
    const sep = path.includes("?") ? "&" : "?";
    const d = await getJSON(`https://api.torn.com/v2/${path}${sep}key=${encodeURIComponent(key)}&comment=PriceWatch`);
    if (d?.error) throw new Error(`Torn API: ${d.error.error}`);
    return d;
  }

  async function catalog() {
    const c = store.get("catalog", null);
    if (c && Date.now() - c.t < CATALOG_TTL_MS && c.items[0]?.length === 4) return c.items;
    const d = await tornAPI("torn/items");
    const items = (d.items || []).map((i) => [i.id, i.name, i.value?.market_price || 0, i.type || ""]);
    store.set("catalog", { t: Date.now(), items });
    return items;
  }

  async function itemMarket(id) {
    const d = await tornAPI(`market/${id}/itemmarket`);
    return (d.itemmarket?.listings || []).map((l) => ({
      src: "Market", price: l.price, qty: l.amount, seller: "",
      key: `im:${id}:${l.price}`,  // no seller in the API: a partial buy must not re-alert
      url: `https://www.torn.com/page.php?sid=ItemMarket#/market/view=search&itemID=${id}`,
    }));
  }

  // weav3r pages hold 100 listings sorted by price: stop at the first page that goes past upTo
  async function bazaars(id, upTo = 0, pages = 1) {
    const all = [];
    for (let p = 1; p <= pages; p++) {
      const d = await getJSON(`https://weav3r.dev/api/marketplace/${id}?page=${p}`);
      const l = d.listings || [];
      all.push(...l);
      if (!d.has_more || !l.length || l[l.length - 1].price > upTo) break;
    }
    return all.map((l) => ({
      src: "Bazaar", price: l.price, qty: l.quantity, seller: l.player_name,
      key: `bz:${l.player_id}:${id}:${l.price}`,
      url: `https://www.torn.com/bazaar.php?userId=${l.player_id}&tt-item-id=${id}`,  // TornTools outlines and scrolls to it
    }));
  }

  // Cheapest bazaar price of every item in one call: detailed listings are fetched only where they matter
  async function bazaarLows() {
    const d = await getJSON("https://weav3r.dev/api/marketplace");
    return Object.fromEntries((d.items || []).filter((i) => i.lowest_price).map((i) => [i.item_id, i.lowest_price]));
  }

  // Market value change over the last 7 daily points (newest first)
  async function trend(id) {
    const h = (await tornAPI(`market/${id}/itemhistory?limit=8`)).itemhistory || [];
    return h.length > 1 && h[h.length - 1].price ? h[0].price / h[h.length - 1].price - 1 : null;
  }

  // ---------- polling (one tab at a time, shared through GM storage) ----------

  let busy = false;
  const pollSeconds = () => (POLL_CHOICES.includes(store.get("pollSeconds")) ? store.get("pollSeconds") : 30);

  async function poll(force = false) {
    const items = watches(), flip = flipSettings();
    const every = pollSeconds() * 1000;
    if (busy || (!items.length && !flip.cats.length) || !store.get("key", "") || (!force && store.get("paused", false))) return;
    if (!force && Date.now() - store.get("lastRun", 0) < every) return;
    busy = true;
    store.set("lastRun", Date.now());
    // matches = listings under the max at this check; a source that failed keeps its previous matches
    const best = store.get("best", {}), seen = store.get("seen", {}), old = store.get("matches", []);
    const matches = [], fresh = [];
    let error = "";
    const fail = (e) => { error = String(e?.message || e); };
    try { await catalog(); } catch {}  // market values of % and ±$ watches; a failure keeps the stored ones
    let lows = null;
    try { lows = await bazaarLows(); } catch (e) { fail(e); }
    const mv = marketValues();
    for (const it of items) {
      const max = priceOf(it, mv);
      // no bazaar listing under the max: the grouped call is enough, no detailed call
      const skipBz = lows && max != null && !(lows[it.id] <= max);
      const res = await Promise.allSettled([itemMarket(it.id), skipBz ? [] : bazaars(it.id)]);
      const [im, bz] = res.map((r) => (r.status === "fulfilled" ? r.value : null));
      res.forEach((r) => { if (r.status === "rejected") fail(r.reason); });
      // cheapest listing of each source, kept from the last check if that source failed
      const low = (l, prev) => (!l ? prev ?? null : l.reduce((a, x) => (!a || x.price < a.price ? x : a), null));
      const pick = (l) => l && { price: l.price, url: l.url };
      const prevBz = best[it.id]?.bz;  // its link stays while the cheapest price is the same
      const bzBest = !skipBz ? pick(low(bz, prevBz)) : lows[it.id] == null ? null
        : { price: lows[it.id], url: prevBz?.price === lows[it.id] ? prevBz.url : null };
      best[it.id] = { im: pick(low(im, best[it.id]?.im)), bz: bzBest, t: Date.now() };
      [[im, "Market"], [bz, "Bazaar"]].forEach(([list, src]) => {
        if (!list) return matches.push(...old.filter((m) => m.id === it.id && m.src === src));
        for (const l of list) {
          if (max == null || l.price > max) continue;
          const m = { ...l, id: it.id, name: it.name, max };
          matches.push(m);
          if (!seen[l.key]) fresh.push(m);
          seen[l.key] = Date.now();
        }
      });
    }
    // the grouped bazaar call failed (rate limit): keep the last opportunities, the red dot tells they are not fresh
    const flips = !flip.cats.length ? [] : lows ? await checkFlips(flip, lows, seen, fresh, fail) : store.get("flips", []);
    for (const k of Object.keys(seen)) if (Date.now() - seen[k] > SEEN_TTL_MS) delete seen[k];
    store.set("best", best);
    store.set("seen", seen);
    store.set("error", error);
    store.set("matches", matches);
    store.set("flips", flips);
    // new opportunities stay highlighted until their item is clicked
    const keys = new Set(flips.map((f) => f.key));
    store.set("unread", [...store.get("unread", []).filter((k) => keys.has(k)), ...fresh.filter((m) => m.flip).map((m) => m.key)]);
    if (flip.cats.length && lows) observe(flips);
    if (fresh.length) notify(fresh, [...matches, ...flips]);
    busy = false;
    render();
    paintBar();
  }

  // Walls of the watched categories, refreshed in rotation; then the listings under each wall minus the gap
  async function checkFlips(flip, lows, seen, fresh, fail) {
    const walls = store.get("walls", {}), list = flipItems(flip.cats), now = Date.now(), old = store.get("flips", []);
    const due = list.filter(([id]) => !walls[id] || now - walls[id].t > WALL_TTL_MS)
      .sort(([a], [b]) => (walls[a]?.t || 0) - (walls[b]?.t || 0)).slice(0, WALLS_PER_CHECK);
    for (const [id, , mv] of due) {
      try {
        const w = { ...walls[id], wall: findWall(await bazaars(id, mv * WALL_CAP, 5), mv), t: now };
        if (w.wall) w.h = track(w.h, now, w.wall);
        if (!w.tt || now - w.tt > TREND_TTL_MS) { try { w.trend = await trend(id); w.tt = now; } catch (e) { fail(e); } }
        walls[id] = w;
      } catch (e) { fail(e); }
    }
    for (const k of Object.keys(walls)) if (!list.some(([id]) => String(id) === k)) delete walls[k];
    store.set("walls", walls);
    const flips = [];
    for (const [id, name, mv] of list) {
      let wall = walls[id]?.wall;
      // a wall computed before the market value moved, or with an older cap: unused, and recomputed first
      if (wall && wall.price > mv * WALL_CAP) { wall = null; walls[id].t = 0; store.set("walls", walls); }
      // no wall (thin market, no big stack): margin against the market value
      const nowall = !wall && !!walls[id] && !walls[id].wall;
      const ref = resaleOf(wall, mv), max = flipMax(ref, flip);
      if ((!wall && !nowall) || !(lows[id] <= max)) continue;
      const kept = old.filter((f) => f.id === id && f.max === max && f.min === flip.min);
      let listings;
      // same cheapest price as at the last check, fetched less than 2 min ago: same listings, no detailed call.
      // A partial buy does not change the cheapest price, hence the 2 min.
      if (kept.length && Math.min(...kept.map((f) => f.price)) === lows[id] && now - (kept[0].at || 0) < FLIP_TTL_MS) listings = kept;
      else {
        try { listings = (await bazaars(id, max, wall ? 2 : 1)).map((l) => ({ ...l, at: now })); } catch (e) { fail(e); flips.push(...kept); continue; }
        // a big stack under the resale price: bought in part, the rest becomes the wall (it will at the next wall refresh)
        const s = findWall(listings, mv);
        if (s && s.price < ref) listings = listings.map((l) => ({ ...l, stack: l.price === s.price && l.qty === s.qty }));
        // these listings reach the wall price: if the wall is gone or half sold, recompute it first at the next check
        const top = listings.length ? listings[listings.length - 1].price : 0;
        if (wall && top >= wall.price && !listings.some((l) => l.price === wall.price && l.qty * 2 >= wall.qty)) {
          walls[id].t = 0;
          store.set("walls", walls);
        }
      }
      for (const l of listings) {
        // a listing must pay for the clicks: buying it, then listing it again
        const m = { ...l, id, name, max, min: flip.min, wall: wall ? wall.price : mv, ref, nowall, flip: true };
        if (l.price > max || resale(m) - l.price < flip.min / l.qty) continue;
        flips.push(m);
        if (!seen[l.key]) fresh.push(m);
        seen[l.key] = now;
      }
    }
    return flips;
  }

  // Wall history, 7 days: segments [first seen, last seen, price, units], a new one when the price or the units change
  function track(h = [], now, wall) {
    h = h.filter((s) => s[1] > now - OBS_DAYS * 86400e3);
    const s = h[h.length - 1];
    if (s && s[2] === wall.price && s[3] === wall.qty && now - s[1] <= SEG_GAP_MS) s[1] = now;
    else h.push([now, now, wall.price, wall.qty]);
    return h;
  }
  // Drops of the wall, and units sold at the wall per hour (fewer units at the same price, tab open in between).
  // ponytail: a wall bought out entirely changes price and is not counted as sold (it may have been taken down): rates read low
  function wallStats(h = []) {
    let drops = 0, worst = 0, sold = 0, ms = 0;
    for (let i = 1; i < h.length; i++) {
      const a = h[i - 1], b = h[i], gap = b[0] - a[1];
      if (b[2] === a[2] && gap <= SEG_GAP_MS) { sold += Math.max(0, a[3] - b[3]); ms += b[0] - a[0]; }
      if (b[2] < a[2] * (1 - WALL_DROP) && gap <= 86400e3) { drops++; worst = Math.min(worst, b[2] / a[2] - 1); }
    }
    return { drops, worst, hours: ms / 3600e3, rate: ms >= RATE_MIN_H * 3600e3 ? sold / (ms / 3600e3) : null };
  }
  const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor((s.length - 1) / 2)] : null; };
  // Opportunities of one item in the log: how many, how long they stayed listed, how far under the wall
  function oppStats(id) {
    const l = Object.values(store.get("obs", { opps: {} }).opps).filter((o) => o.id === id);
    return { n: l.length, life: median(l.map((o) => o.last - o.first)), gap: median(l.map((o) => o.gap)) };
  }
  // Hours of the day with the most opportunities per hour actually watched (at least one hour watched)
  function bestHours() {
    const obs = store.get("obs", { opps: {}, cover: {} }), watched = {}, seen = {};
    for (const [k, sec] of Object.entries(obs.cover)) if (k.length > 10) watched[+k.slice(11)] = (watched[+k.slice(11)] || 0) + sec;
    for (const o of Object.values(obs.opps)) { const h = new Date(o.first).getHours(); seen[h] = (seen[h] || 0) + 1; }
    return Object.keys(watched).filter((h) => watched[h] >= 3600 && seen[h]).map((h) => [h, seen[h] / (watched[h] / 3600)])
      .sort((a, b) => b[1] - a[1]).slice(0, 3);
  }

  // Opportunity log of this device, 7 days: each listing under a wall (first and last time seen), and the time
  // actually watched per hour, so "no opportunity" and "not watching" are not mixed up
  const pad = (n) => String(n).padStart(2, "0");
  const dayKey = (t) => { const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
  function observe(flips) {
    const now = Date.now(), cut = now - OBS_DAYS * 86400e3, obs = store.get("obs", { opps: {}, cover: {} });
    const hour = `${dayKey(now)} ${pad(new Date(now).getHours())}`;
    obs.cover[hour] = (obs.cover[hour] || 0) + pollSeconds();
    for (const f of flips) {
      const o = obs.opps[f.key];
      obs.opps[f.key] = o ? { ...o, last: now } : { id: f.id, p: f.price, q: f.qty, gap: 1 - f.price / f.wall, first: now, last: now };
    }
    for (const k of Object.keys(obs.opps)) if (obs.opps[k].last < cut) delete obs.opps[k];
    for (const k of Object.keys(obs.cover)) if (k < dayKey(cut)) delete obs.cover[k];
    store.set("obs", obs);
  }

  // Rising chime (C5 E5 G5), bell-like: sharp attack, slow decay, a faint octave on top.
  // Browsers only allow sound after a click on the page, so the context is created and resumed on the first click.
  let audio = null;
  const unlockAudio = () => {
    try { audio = audio || new (window.AudioContext || window.webkitAudioContext)(); audio.resume(); } catch {}
  };
  document.addEventListener("pointerdown", unlockAudio, true);
  function chime(force = false) {
    if (!audio || !(force || store.get("sound", true))) return;
    audio.resume();
    const t0 = audio.currentTime + 0.05;
    [523.25, 659.25, 783.99].forEach((hz, i) => {
      const at = t0 + i * 0.1;
      for (const [mult, vol] of [[1, 0.25], [2, 0.06]]) {
        const osc = audio.createOscillator(), gain = audio.createGain();
        osc.type = "sine";
        osc.frequency.value = hz * mult;
        gain.gain.setValueAtTime(0.0001, at);
        gain.gain.exponentialRampToValueAtTime(vol, at + 0.01);
        gain.gain.exponentialRampToValueAtTime(0.0001, at + 1.6);
        osc.connect(gain).connect(audio.destination);
        osc.start(at);
        osc.stop(at + 1.7);
      }
    });
  }

  // New listings trigger the alert, but it always points to the best current listing of the items concerned
  function notify(fresh, matches) {
    if (!store.get("notify", true)) return;  // notifications paused: checks and the log go on
    const ids = [...new Set(fresh.map((m) => m.id))], a = alertOf(ids, matches);
    if (typeof GM_notification === "function") {
      try { GM_notification({ title: "Price Watch", text: a.text, onclick: () => window.open(a.go, "_blank") }); } catch {}
    }
    store.set("bar", ids);
    chime();
  }

  // ---------- UI ----------

  const money = (n) => (n == null ? "-" : "$" + Number(n).toLocaleString("en-US"));
  const pctText = (x) => `${(x * 100).toFixed(1)}%`;
  const duration = (ms) => (ms < 60e3 ? "<1 min" : ms < 3600e3 ? `${Math.round(ms / 60e3)} min` : `${(ms / 3600e3).toFixed(1)} h`);
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  let panel = null, open = store.get("open", false), tab = store.get("key", "") ? store.get("tab", "watch") : "settings";
  let shareText = "", shareMsg = "";  // kept across re-renders (a poll redraws the panel)
  const modeButtons = (mode, id) => `<span class="o-seg">${MODES.map(([k, label, tip]) =>
    `<button type="button" class="${k === mode ? "is-on" : ""}" data-mode="${k}" data-id="${id}" title="${esc(tip)}">${label}</button>`).join("")}</span>`;
  const PLACEHOLDERS = { pct: "% of market", delta: "± $", fixed: "Max price" };
  const addMode = () => (isMode(store.get("addMode")) ? store.get("addMode") : "pct");

  // Shared settings: watched items, check interval and flipping settings; the API key is never included
  const exportShared = () => JSON.stringify({ priceWatch: 1, items: watches(), pollSeconds: pollSeconds(), flip: flipSettings() });
  function importShared(text) {
    let d;
    try { d = JSON.parse(text); } catch { return "This is not valid JSON."; }
    // settings shared before 1.9 have a fixed max instead of a mode and a value
    const items = Array.isArray(d?.items) ? d.items.map((i) => (i?.mode ? i : { ...i, mode: "fixed", value: i?.max })) : null;
    if (!items || !items.every((i) => Number.isInteger(i?.id) && typeof i.name === "string" && isMode(i.mode) && validValue(i.mode, Number(i.value)))) {
      return "These are not Price Watch settings.";
    }
    store.set("items", items.map((i) => ({ id: i.id, name: i.name, mode: i.mode, value: Number(i.value) })));
    if (POLL_CHOICES.includes(d.pollSeconds)) store.set("pollSeconds", d.pollSeconds);
    if (Array.isArray(d.flip?.cats) && d.flip.cats.every((c) => typeof c === "string")) {
      store.set("flip", { cats: d.flip.cats, show: d.flip.show === "pct" ? "pct" : "delta",
        ...(d.flip.margin >= 0 ? { margin: Number(d.flip.margin) } : {}), ...(d.flip.min >= 0 ? { min: Number(d.flip.min) } : {}),
        ...(validBan(d.flip.ban) ? { ban: d.flip.ban.map((b) => ({ id: b.id, name: b.name })) } : {}) });
    }
    return "";
  }

  // Alert bar, styled like Torn Oracle's export alert: on top of the page content, every Torn tab, as long as
  // the alerted item has a listing under its max; the close button hides it until the next alert
  const BAR_ID = "price-watch-bar";
  // ---------- ghost trade: 💵 takes back the cash an opportunity needs ----------
  // The trade id is the last one opened on its money page. On that page, 💵 writes the new total (Torn wants the amount
  // left in the trade, not the amount taken) and clicks Torn's own Change button; anywhere else it opens that page.
  const tradeHash = () => new URLSearchParams(location.hash.slice(1));
  const onTradeMoney = () => location.pathname.includes("trade.php") && tradeHash().get("step") === "addmoney";
  const noteTrade = () => { if (onTradeMoney() && tradeHash().get("ID")) store.set("tradeId", tradeHash().get("ID")); };
  const digits = (s) => Number(String(s ?? "").replace(/\D/g, "")) || 0;
  // null until Torn has drawn its sidebar: no 💵 then, rather than one on every row
  // after a take, the cash expected on you until the sidebar shows it: no 💵 to click again meanwhile
  let expectedCash = null, lastCash;
  const cashOnHand = () => {
    const m = document.getElementById("user-money"), c = m ? digits(m.dataset.money ?? m.textContent) : null;
    if (expectedCash != null && c != null && c >= expectedCash) expectedCash = null;
    return expectedCash != null ? Math.max(c ?? 0, expectedCash) : c;
  };
  // the cash on you changed (sidebar drawn, take done, purchase made): redraw the 💵 buttons
  const cashCheck = () => { const c = cashOnHand(); if (c !== lastCash) { lastCash = c; if (open) render(); } };
  const cashBtn = (cost) => { const cash = cashOnHand(), need = cost - (cash ?? cost);
    return need > 0 ? `<button class="o-icon o-cash" data-take="${need}" title="Withdraw ${money(need)} from your trade">💵</button>` : ""; };
  function takeCash(need) {
    const id = store.get("tradeId", "");
    if (!onTradeMoney() || tradeHash().get("ID") !== id) { location.href = id ? `/trade.php#step=addmoney&ID=${id}` : "/trade.php"; return; }
    const input = document.querySelector("input.input-money"), submit = document.querySelector('input[type="submit"].torn-btn');
    if (!input || !submit) { store.set("error", "Trade form not found"); render(); return; }
    const parked = digits(input.value), left = String(Math.max(0, parked - need));
    for (const el of document.querySelectorAll('input.input-money, input[name="amount"]')) {
      el.value = left;
      el.setAttribute("data-money", left);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    }
    submit.click();
    expectedCash = (cashOnHand() ?? 0) + Math.min(need, parked);
    cashCheck();
  }

  // the listings of one item, grouped: units, price range (several listings when it is a range), cost of buying them all (sep: before the cost)
  const groupText = (l, sep = " · ") => {
    const lo = Math.min(...l.map((x) => x.price)), hi = Math.max(...l.map((x) => x.price));
    const u = l.reduce((n, x) => n + x.qty, 0);
    return `${u} unit${u > 1 ? "s" : ""} ${hi > lo ? `from ${money(lo)} to ${money(hi)}` : `at ${money(lo)}`}`
      + `${sep}cost ${money(l.reduce((n, x) => n + x.price * x.qty, 0))}`;
  };
  // Risks of a flip that the script can see: falling market value, a wall over the market value, a wall smaller than
  // what you would buy (reselling, you would become the wall), and from the 7-day log: an unstable wall, a slow resale,
  // listings other flippers leave alone, an unusual gap. Events are not detectable.
  // o: the cheapest listing of the item (id, price, wall); units: all the units you would buy.
  const RISK_LABELS = { safe: "safe", neutral: "neutral", risky: "risky", very: "very risky" };
  const riskOf = (o, units) => {
    const w = store.get("walls", {})[o.id], mv = marketValues()[o.id], s = wallStats(w?.h), op = oppStats(o.id), r = [], info = [];
    if (o.nowall) r.push("no wall");
    // a big stack under the wall says it all: the other wall risks follow from it
    const stack = store.get("flips", []).some((f) => f.id === o.id && f.stack);
    if (stack) r.push("this might be the new wall");
    if (w?.trend != null && w.trend < -0.03) r.push(`market value ${pctText(w.trend)} over 7 days`);
    const unstable = s.drops >= WALL_UNSTABLE;
    if (stack) {
      if (mv && w?.wall && w.wall.price > mv * MV_OVER_SOFT) r.push(`next wall ${pctText(w.wall.price / mv - 1)} above market value`);
    } else {
      if (unstable) r.push(`wall fell ${s.drops}x this week (down to ${pctText(s.worst)})`);
      if (mv && w?.wall && unstable && w.wall.price > mv * MV_OVER_SOFT) r.push(`wall ${pctText(w.wall.price / mv - 1)} above market value`);
      if (w?.wall && w.wall.qty < units) r.push(`wall of ${w.wall.qty} units, fewer than the ${units} you would buy`);
      if (s.rate != null) {
        const t = s.rate ? units / s.rate : Infinity, txt = s.rate ? `~${duration(t * 3600e3)} to resell ${units} at the wall` : `no sale at the wall in ${s.hours.toFixed(1)} h watched`;
        (t > RESELL_SLOW_H ? r : info).push(txt);
      }
      if (op.n >= OBS_MIN && op.life > IGNORED_H * 3600e3) r.push(`flippers leave it: listings under the wall last ${duration(op.life)}`);
      if (op.n >= OBS_MIN && o.wall && 1 - o.price / o.wall - op.gap > GAP_UNUSUAL) r.push(`gap ${pctText(1 - o.price / o.wall)} vs usual ${pctText(op.gap)}`);
    }
    const level = r.length > 1 ? "very" : r.length ? "risky" : w?.trend == null || !mv ? "neutral" : "safe";
    const why = [r.join(" · ") || (level === "safe" ? "No risk found" : "No risk found, market value trend not loaded yet"), ...info].join(" · ");
    // contested: not a risk of loss, a listing you will often miss
    const fast = op.n >= OBS_MIN && op.life < 2 * pollSeconds() * 1000;
    return `<span class="o-risk r-${level}" title="${esc(why)}">${RISK_LABELS[level]}</span>${fast ? ` <span class="o-risk r-contest"
      title="${esc(`Listings under the wall last ${duration(op.life)} (median of ${op.n} in 7 days): buy at once, other flippers are on it`)}">contested</span>` : ""}`;
  };
  // the alert: best item first, all its listings under the max (or under the wall) grouped
  const alertOf = (ids, list) => {
    const a = list.filter((m) => ids.includes(m.id)).sort((x, y) => x.price / x.max - y.price / y.max)[0];
    const l = a && list.filter((m) => m.id === a.id && !!m.flip === !!a.flip);
    if (!a) return a;
    // margin: resale $1 under the wall for a flip, at market value for a watch; per unit (in $ or %, as set) and in total
    const ref = a.flip ? resale(a) : marketValues()[a.id], f = flipSettings();
    // HTML: only the figures are highlighted
    const hi = (v) => `<strong class="oa-margin">${esc(v)}</strong>`;
    const margin = ref ? `margin ${hi(f.show === "pct" ? pctText((ref - a.price) / a.price) : money(ref - a.price))}`
      + ` · total ${hi(money(l.reduce((n, x) => n + (ref - x.price) * x.qty, 0)))}` : "";
    // one listing: straight to it; several: the item market search, which lists them all
    return { ...a, text: `${a.name}: ${groupText(l)}`, margin, units: l.reduce((n, x) => n + x.qty, 0), go: l.length === 1 ? a.url : marketSearch(a.id) };
  };

  // an item clicked (panel row or alert): its opportunities are seen, the alert moves on to the next item
  function markRead(id) {
    const read = new Set(store.get("flips", []).filter((f) => f.id === id).map((f) => f.key));
    store.set("unread", store.get("unread", []).filter((k) => !read.has(k)));
    store.set("bar", store.get("bar", []).filter((i) => i !== id));
    paintBar();
  }

  function paintBar() {
    const ids = store.get("notify", true) ? store.get("bar", []) : [], maxOf = maxMap(), flipOn = flipSettings().cats.length > 0;
    const a = alertOf(ids, [...store.get("matches", []).filter((m) => maxOf[m.id] != null && m.price <= maxOf[m.id]).map((m) => ({ ...m, max: maxOf[m.id] })),
      ...(flipOn ? store.get("flips", []) : [])]);
    let bar = document.getElementById(BAR_ID);
    if (!a) { bar?.remove(); return; }
    if (!bar) {
      bar = document.createElement("div");
      bar.id = BAR_ID;
      const onBar = (e) => {
        const go = e.target.closest("[data-read]");
        if (go) { markRead(Number(go.dataset.read)); render(); return; }
        if (!e.target.closest("[data-close]")) return;
        store.set("bar", []);
        paintBar();
      };
      bar.addEventListener("click", onBar);
      // middle click opens a new tab without a click event: it marks the item as seen too
      bar.addEventListener("auxclick", (e) => e.button === 1 && e.target.closest("[data-read]") && onBar(e));
    }
    const wrap = document.querySelector(".content-wrapper");
    if (wrap) { if (wrap.firstChild !== bar) wrap.insertBefore(bar, wrap.firstChild); }
    else if (!bar.isConnected) document.body.prepend(bar);
    bar.classList.toggle("o-dark", document.body.classList.contains("dark-mode"));
    // margin and total in the line above the button, before the risk label
    const margin = a.margin ? ` · ${a.margin}` : "";
    const html = `<div class="oa-line"><span class="oa-brand">Price Watch</span>
        <span class="oa-note">${a.flip ? `Flip: ${flipSettings().show === "pct" ? pctText(1 - a.price / a.wall) : money(a.wall - a.price)} under ${a.nowall ? "market value" : "the wall"} (${money(a.wall)})${margin} · ${riskOf(a, a.units)}` : `Under max price (${money(a.max)})${margin}${a.margin ? " vs market value" : ""}`}</span>
        <button type="button" class="oa-x" data-close title="Hide until the next alert">&times;</button></div>
      <a class="oa-go" href="${esc(a.go)}" data-read="${a.id}">${esc(a.text)}</a>`;
    if (bar.dataset.html !== html) { bar.innerHTML = html; bar.dataset.html = html; }
  }

  function ensureLauncher() {
    const current = document.getElementById(LAUNCHER_ID);
    if (current && !current.classList.contains("is-floating")) return;
    const list = document.querySelector('#sidebarroot ul[class*="status-icons_"], #sidebarroot ul[class*="statusIcons_"]');
    if (current && !list) return;
    current?.remove();  // the status icons showed up after the floating fallback
    const li = document.createElement(list ? "li" : "div");
    li.id = LAUNCHER_ID;
    if (!list) li.classList.add("is-floating");
    li.innerHTML = `<button type="button" title="Price Watch" aria-label="Price Watch">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M21.4 11.6 12.4 2.6A2 2 0 0 0 11 2H4a2 2 0 0 0-2 2v7c0 .55.22 1.05.59 1.42l9 9a2 2 0 0 0 2.82 0l7-7a2 2 0 0 0 0-2.82ZM6.5 8A1.5 1.5 0 1 1 6.5 5a1.5 1.5 0 0 1 0 3Z"/></svg></button>`;
    li.querySelector("button").addEventListener("click", (e) => { e.preventDefault(); open = !open; store.set("open", open); render(); });
    (list || document.body)[list ? "prepend" : "appendChild"](li);
  }

  function render() {
    if (!panel) {
      panel = document.createElement("div");
      panel.id = "price-watch-panel";
      document.body.appendChild(panel);
      panel.addEventListener("click", onClick);
      panel.addEventListener("auxclick", (e) => e.button === 1 && e.target.closest("[data-read]") && onClick(e));
      panel.addEventListener("submit", onSubmit);
      panel.addEventListener("change", onChange);
      panel.addEventListener("input", (e) => { if (e.target.name === "share") shareText = e.target.value; });
    }
    panel.classList.toggle("o-dark", document.body.classList.contains("dark-mode"));
    panel.classList.toggle("is-open", open);
    document.querySelector(`#${LAUNCHER_ID} button`)?.setAttribute("aria-expanded", String(open));
    if (!open) return;
    const items = watches(), best = store.get("best", {}), maxOf = maxMap();
    // listings of the item picked in the dropdown (remembered; first watch if it was removed)
    const shownId = items.some((i) => i.id === store.get("shown")) ? store.get("shown") : items[0]?.id;
    const matches = store.get("matches", []).filter((m) => m.id === shownId && maxOf[shownId] != null && m.price <= maxOf[m.id])
      .sort((a, b) => a.price - b.price);
    const key = store.get("key", ""), error = store.get("error", ""), last = store.get("lastRun", 0);
    const paused = store.get("paused", false);
    const mv = marketValues();
    const rows = items.map((it) => {
      const b = best[it.id] || {}, max = maxOf[it.id];
      const hit = (l) => (l?.price != null && max != null && l.price <= max ? "go" : "");
      const cell = (l) => (l?.url ? `<a class="o-best" href="${esc(l.url)}">${money(l.price)}</a>` : money(l?.price ?? (typeof l === "number" ? l : null)));
      const sub = it.mode === "fixed" ? "" : `<span class="o-sub">${max == null ? "no market value" : "= " + money(max)}</span>`;
      return `<tr><td>${esc(it.name)}${mv[it.id] ? `<span class="o-sub">Market value: ${money(mv[it.id])}</span>` : ""}</td>
        <td class="num"><div class="o-mode"><input type="number" class="o-max" data-id="${it.id}" value="${it.value}" step="any">${modeButtons(it.mode, it.id)}</div>${sub}</td>
        <td class="num ${hit(b.im)}">${cell(b.im)}</td><td class="num ${hit(b.bz)}">${cell(b.bz)}</td>
        <td><button class="o-icon" data-del="${it.id}" title="Remove">✕</button></td></tr>`;
    }).join("");
    const alertRows = matches.slice(0, 5).map((a) => `<tr><td><a href="${esc(a.url)}">${a.src}</a>
        <span class="o-sub">${a.seller ? esc(a.seller) : "Item market"}</span></td>
        <td class="num go">${money(a.price)}</td><td class="num">x${a.qty}</td><td>${cashBtn(a.price * a.qty)}</td></tr>`).join("");
    panel.innerHTML = `
      <div class="o-head"><span class="o-dot ${error ? "is-bad" : key && !paused ? "is-live" : "is-warn"}"></span>
        <span class="o-brand">Price Watch</span>
        <span class="o-head-line">${paused ? "Paused" : error ? esc(error) : last ? "Last check " + new Date(last).toLocaleTimeString() : "Not checked yet"}</span>
        <button class="o-btn ${paused ? "is-primary" : ""}" data-act="pause">${paused ? "Resume" : "Pause"}</button>
        <button class="o-icon" data-act="close" title="Close">✕</button></div>
      <div class="o-tabs">
        <button class="o-tab ${tab === "watch" ? "is-on" : ""}" data-tab="watch">Watch</button>
        <button class="o-tab ${tab === "flip" ? "is-on" : ""}" data-tab="flip">Flipping</button>
        <button class="o-tab ${tab === "settings" ? "is-on" : ""}" data-tab="settings">Settings</button></div>
      <div class="o-body${tab === "watch" ? " is-watch" : tab === "flip" ? " is-flip" : ""}">${tab === "flip" ? flipTab() : tab === "settings" ? `
        <div class="o-sec"><h4>Check every</h4>
        <div class="o-acts"><select name="poll">${POLL_CHOICES.map((s) => `<option value="${s}"${s === pollSeconds() ? " selected" : ""}>${s < 60 ? s + " s" : s / 60 + " min"}</option>`).join("")}</select></div>
        <label class="o-check"><input type="checkbox" name="notify"${store.get("notify", true) ? " checked" : ""}> Enable notifications</label>
        <p class="o-note">Unchecked: no alert bar and no browser notification. Checks and the flipping log go on.</p>
        <div class="o-acts"><label class="o-check"><input type="checkbox" name="sound"${store.get("sound", true) ? " checked" : ""}> Alert sound</label>
        <button type="button" class="o-btn" data-act="chime">Test</button></div>
        <p class="o-note">Plays even in a background tab, once you have clicked anywhere on the Torn page since it loaded.</p></div>
        <div class="o-sec"><h4>Flipping</h4>
        <p class="o-note o-first">Watched categories</p>
        ${categoryBoxes()}
        <div class="o-row" title="Resale $1 under the wall, never over the market value (the market value when there is no wall)"><span>Minimum margin (%)</span><input type="number" class="o-flipv" name="flipMargin" value="${flipSettings().margin}" step="any" min="0"></div>
        <div class="o-row" title="Smaller listings are ignored: they do not pay for the clicks"><span>Minimum gain per listing ($)</span><input type="number" class="o-flipv" name="flipMin" value="${flipSettings().min}" step="1000" min="0"></div>
        <div class="o-row"><span>Show the margin per unit in</span><span class="o-seg">${[["pct", "%", "Percent of the purchase price"], ["delta", "$", "Dollars"]].map(([k, label, tip]) => `<button type="button" class="${k === flipSettings().show ? "is-on" : ""}" data-fshow="${k}" title="${tip}">${label}</button>`).join("")}</span></div>
        <p class="o-note">Banned items: left out of flipping</p>
        <form class="o-acts" data-form="ban">
          <input type="text" name="name" list="price-watch-items" placeholder="Item name" class="o-grow" required>
          <button class="o-btn">Ban</button></form>
        <datalist id="price-watch-items"></datalist>
        ${flipSettings().ban.length ? `<div class="o-cats">${flipSettings().ban.map((b) => `<label>${esc(b.name)} <button type="button" class="o-icon" data-unban="${b.id}" title="Unban">✕</button></label>`).join("")}</div>` : ""}
        </div>
        <div class="o-sec"><h4>API key</h4>
        <form class="o-acts" data-form="key">
          <input type="password" name="key" placeholder="Public Only API key" value="${esc(key)}" class="o-grow">
          <button class="o-btn">Save key</button></form>
        <p class="o-note">A <b>Public Only</b> key is enough. It stays in your userscript manager and is only sent to api.torn.com.</p>
        <p class="o-note">Market: Torn API. Bazaars: weav3r.dev (community data, can lag a few minutes). Nothing is ever bought for you.</p></div>
        <div class="o-sec"><h4>Share settings</h4>
        <p class="o-note">Watched items, max prices, check interval and flipping settings. Your API key is not included. Importing replaces your watch list.</p>
        <textarea class="o-share" name="share" rows="5" spellcheck="false" placeholder="Paste settings here to import them">${esc(shareText)}</textarea>
        <div class="o-acts">
          <button class="o-btn" data-act="share-export">Copy my settings</button>
          <button class="o-btn" data-act="share-import">Import</button></div>
        ${shareMsg ? `<p class="o-note">${esc(shareMsg)}</p>` : ""}</div>
        ${VERSION ? `<p class="o-note">Price Watch v${esc(VERSION)}</p>` : ""}` : `
        ${key ? "" : `<div class="o-banner">Enter a <b>Public Only</b> API key in Settings to start.</div>`}
        <form class="o-acts o-add" data-form="add">
          <input type="text" name="name" list="price-watch-items" placeholder="Item name" class="o-grow" required>
          <input type="number" name="value" placeholder="${PLACEHOLDERS[addMode()]}" step="any" required>
          ${modeButtons(addMode(), "add")}
          <button class="o-btn is-primary">Add</button></form>
        <datalist id="price-watch-items"></datalist>
        <div class="o-scroll o-list"><table><thead><tr><th>Item</th><th class="num">Max</th><th class="num">Market</th><th class="num">Bazaar</th><th></th></tr></thead>
          <tbody>${rows || `<tr><td colspan="5" class="o-empty">No item watched yet.</td></tr>`}</tbody></table></div>
        <h4 class="o-h-pick">Under max price${matches.length ? ` (${matches.length})` : ""}
          ${items.length ? `<select name="shown">${items.map((i) => `<option value="${i.id}"${i.id === shownId ? " selected" : ""}>${esc(i.name)}</option>`).join("")}</select>` : ""}</h4>
        <div class="o-scroll"><table><tbody>${alertRows || `<tr><td class="o-empty">Nothing under your max price.</td></tr>`}</tbody></table></div>
        <div class="o-acts">
          <button class="o-btn" data-act="check">Check now</button>
        </div>`}
      </div>`;
    fillCatalog();
  }

  const arrow = (t) => (t == null ? "" : `<span style="font-size: 14px; font-weight: bold; color: var(${t < -0.03 ? "--o-bad" : t > 0.03 ? "--o-go" : "--o-faint"})" title="Market value over 7 days: ${t >= 0 ? "+" : ""}${pctText(t)}">${t < -0.03 ? "↓" : t > 0.03 ? "↑" : "→"}</span>`);

  // Categories whose walls are searched for flips (Settings)
  function categoryBoxes() {
    const f = flipSettings(), cats = [...new Set(catalogItems().map((i) => i[3]).filter((c) => c && c !== "Unused"))].sort();
    return `<div class="o-cats">${cats.map((c) => `<label><input type="checkbox" name="cat" value="${esc(c)}"${f.cats.includes(c) ? " checked" : ""}> ${esc(c)}</label>`).join("") || `<span class="o-note">Loading items…</span>`}</div>`;
  }

  function flipTab() {
    const f = flipSettings(), walls = store.get("walls", {});
    const list = flipItems(f.cats), flips = store.get("flips", []);
    // one row per item: its listings under the wall, sorted by the margin of the cheapest one
    const byItem = {};
    for (const o of flips) (byItem[o.id] ||= []).push(o);
    const groups = Object.values(byItem).map((l) => l.sort((a, b) => a.price - b.price))
      .sort((a, b) => flipMargin(b[0], f) - flipMargin(a[0], f));
    const unread = new Set(store.get("unread", []));
    const opps = groups.slice(0, 10).map((l) => { const o = l[0];
      return `<tr${l.some((x) => unread.has(x.key)) ? ' class="is-new"' : ""}><td><a href="${esc(l.length === 1 ? o.url : marketSearch(o.id))}" data-read="${o.id}">${esc(o.name)}</a> · ${riskOf(o, l.reduce((n, x) => n + x.qty, 0))}
        <span class="o-sub">${groupText(l, "<br>")} ${cashBtn(l.reduce((n, x) => n + x.price * x.qty, 0))}</span></td>
        <td class="num"><span title="${o.nowall ? "No wall: market value" : "Wall: the cheapest big stack in bazaars"}">${money(o.wall)}</span><span class="o-sub">${arrow(walls[o.id]?.trend)}</span></td>
        <td class="num go">${f.show === "pct" ? pctText(flipMargin(o, f)) : money(flipMargin(o, f))}<span class="o-sub">total ${money(l.reduce((n, x) => n + (resale(x) - x.price) * x.qty, 0))}</span></td></tr>`; }).join("");
    const withWall = list.filter(([id]) => walls[id]?.wall), thin = list.filter(([id]) => walls[id] && !walls[id].wall);
    const pending = list.length - withWall.length - thin.length, hours = bestHours();
    // only the walls of the opportunities shown
    const shownIds = new Set(groups.slice(0, 10).map((l) => l[0].id)), shownWalls = withWall.filter(([id]) => shownIds.has(id));
    const wallRows = shownWalls.map(([id, name, mv]) => { const w = walls[id].wall; return `<tr><td>${esc(name)}</td>
        <td class="num">${money(w.price)}<span class="o-sub">x${w.qty} · ${pctText(w.price / mv)} of market</span></td>
        <td class="num">${arrow(walls[id].trend)}</td></tr>`; }).join("");
    return `
      <h4>Opportunities${groups.length ? ` (${groups.length})` : ""}</h4>
      <div class="o-scroll o-list"><table><thead><tr><th>Item</th><th class="num">Wall</th><th class="num">Best margin / unit</th></tr></thead>
        <tbody>${opps || `<tr><td colspan="3" class="o-empty">${f.cats.length ? "Nothing to buy right now." : "Pick watched categories in Settings."}</td></tr>`}</tbody></table></div>
      ${list.length ? `<h4>Walls (${shownWalls.length})</h4>
      <div class="o-scroll o-list o-walls"><table><tbody>${wallRows || `<tr><td class="o-empty">No opportunity right now.</td></tr>`}</tbody></table></div>
      ${pending ? `<p class="o-note">${pending} items not analysed yet (${WALLS_PER_CHECK} per check).</p>` : ""}` : ""}
      ${hours.length ? `<p class="o-note">Best hours (7 days, opportunities per hour watched): ${hours.map(([h, n]) => `${pad(h)}:00 ${n.toFixed(1)}`).join(" · ")}</p>` : ""}`;
  }

  async function fillCatalog() {
    if (!store.get("key", "")) return;
    try {
      const before = store.get("catalog", null)?.t;
      const items = await catalog();
      if (store.get("catalog", null)?.t !== before) return render();  // fresh market values
      const dl = panel.querySelector("#price-watch-items");
      if (dl && !dl.children.length) dl.innerHTML = items.map(([, n]) => `<option value="${esc(n)}">`).join("");
    } catch {}
  }

  function onClick(e) {
    const a = e.target.closest("[data-read]");
    if (a) {
      markRead(Number(a.dataset.read));
      a.closest("tr").classList.remove("is-new");
      return;
    }
    const b = e.target.closest("button");
    if (!b) return;
    if (b.dataset.take) takeCash(Number(b.dataset.take));
    else if (b.dataset.tab) { tab = b.dataset.tab; store.set("tab", tab); shareMsg = ""; render(); }
    else if (b.dataset.unban) {
      const f = flipSettings();
      store.set("flip", { ...f, ban: f.ban.filter((x) => String(x.id) !== b.dataset.unban) });
      render();
      poll(true);
    } else if (b.dataset.fshow) { store.set("flip", { ...flipSettings(), show: b.dataset.fshow }); render(); }
    else if (b.dataset.mode && b.dataset.id === "add") {
      // no re-render: it would clear what is typed in the form
      store.set("addMode", b.dataset.mode);
      b.parentNode.querySelectorAll("button").forEach((x) => x.classList.toggle("is-on", x === b));
      b.closest("form").querySelector("[name=value]").placeholder = PLACEHOLDERS[b.dataset.mode];
    } else if (b.dataset.mode) {
      const mv = marketValues();
      store.set("items", watches().map((i) => (String(i.id) === b.dataset.id && i.mode !== b.dataset.mode
        ? { ...i, mode: b.dataset.mode, value: convert(i, b.dataset.mode, mv) } : i)));
      render();
      poll(true);
    }
    else if (b.dataset.act === "share-export") {
      shareText = exportShared();
      navigator.clipboard.writeText(shareText).then(() => "Settings copied.", () => "Settings are in the box. Copy them from there.")
        .then((m) => { shareMsg = m; render(); });
    } else if (b.dataset.act === "share-import") {
      if (!shareText.trim()) { shareMsg = "Paste settings into the box first."; render(); return; }
      const err = importShared(shareText.trim());
      shareMsg = err || `Imported ${store.get("items", []).length} watched items.`;
      if (!err) { shareText = ""; poll(true); }
      render();
    }
    else if (b.dataset.del) {
      store.set("items", store.get("items", []).filter((i) => String(i.id) !== b.dataset.del));
      render();
    } else if (b.dataset.act === "close") { open = false; store.set("open", false); render(); }
    else if (b.dataset.act === "check") poll(true);
    else if (b.dataset.act === "chime") chime(true);
    else if (b.dataset.act === "pause") { store.set("paused", !store.get("paused", false)); render(); }
  }

  async function onSubmit(e) {
    e.preventDefault();
    const f = e.target, data = new FormData(f);
    if (f.dataset.form === "key") {
      store.set("key", String(data.get("key")).trim());
      store.set("error", "");
      tab = "watch";
      render();
      return;
    }
    const name = String(data.get("name")).trim().toLowerCase(), value = Number(data.get("value")), mode = addMode();
    if (f.dataset.form === "ban") {
      try {
        const hit = (await catalog()).find(([, n]) => n.toLowerCase() === name);
        if (!hit) throw new Error(`unknown item "${data.get("name")}"`);
        const fs = flipSettings();
        store.set("flip", { ...fs, ban: [...fs.ban.filter((x) => x.id !== hit[0]), { id: hit[0], name: hit[1] }] });
        store.set("error", "");
        markRead(hit[0]);  // its current alert goes away
        store.set("flips", store.get("flips", []).filter((x) => x.id !== hit[0]));
      } catch (err) { store.set("error", String(err.message || err)); }
      render();
      return;
    }
    try {
      if (!validValue(mode, value)) throw new Error("the price must be above 0");
      const hit = (await catalog()).find(([, n]) => n.toLowerCase() === name);
      if (!hit) throw new Error(`unknown item "${data.get("name")}"`);
      const items = watches().filter((i) => i.id !== hit[0]);
      store.set("items", [...items, { id: hit[0], name: hit[1], mode, value }]);
      store.set("error", "");
      render();
      poll(true);
    } catch (err) {
      store.set("error", String(err.message || err));
      render();
    }
  }

  function onChange(e) {
    const t = e.target;
    if (t.classList.contains("o-max")) {
      store.set("items", watches().map((i) => (String(i.id) === t.dataset.id && validValue(i.mode, Number(t.value))
        ? { ...i, value: Number(t.value) } : i)));
      render();
      poll(true);  // a higher max needs listings the last check did not keep
    } else if (t.name === "cat") {
      const f = flipSettings();
      store.set("flip", { ...f, cats: t.checked ? [...new Set([...f.cats, t.value])] : f.cats.filter((c) => c !== t.value) });
      render();
      poll(true);
    } else if (t.name === "flipMargin" && t.value !== "" && Number(t.value) >= 0) {
      store.set("flip", { ...flipSettings(), margin: Number(t.value) });
      render();
      poll(true);
    } else if (t.name === "flipMin" && Number(t.value) >= 0) {
      store.set("flip", { ...flipSettings(), min: Number(t.value) });
      render();
      poll(true);
    } else if (t.name === "poll") store.set("pollSeconds", Number(t.value));
    else if (t.name === "notify") { store.set("notify", t.checked); paintBar(); }
    else if (t.name === "sound") store.set("sound", t.checked);
    else if (t.name === "shown") { store.set("shown", Number(t.value)); render(); }
  }

  // ---------- style (from Torn Oracle: Travel) ----------

  const CSS = `
#price-watch-panel {
  --o-bg: #ffffff; --o-bg-sunk: #f4f6f8; --o-bg-raise: #ffffff; --o-line: #dde3e9;
  --o-text: #10161c; --o-dim: #4a5763; --o-faint: #626f7c; --o-accent: #0d9488;
  --o-go: #047857; --o-warn: #b45309; --o-bad: #b91c1c; --o-bad-soft: #fee2e2;
  --o-radius: 10px;
  position: fixed; right: 18px; bottom: 18px; z-index: 2147483646;
  width: min(420px, calc(100vw - 24px)); max-height: calc(100vh - 36px); max-height: calc(100dvh - 36px);
  display: none; flex-direction: column; box-sizing: border-box;
  border: 1px solid var(--o-line); border-radius: var(--o-radius);
  background: var(--o-bg); color: var(--o-text); box-shadow: 0 18px 50px rgba(0,0,0,.35);
  font: 13px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; overflow: hidden;
  color-scheme: light;
}
#price-watch-panel.o-dark {
  --o-bg: #171d24; --o-bg-sunk: #10151b; --o-bg-raise: #1e262f; --o-line: #2c3742;
  --o-text: #e7edf3; --o-dim: #b3c0cd; --o-faint: #97a5b3; --o-accent: #2dd4bf;
  --o-go: #34d399; --o-warn: #fbbf24; --o-bad: #f87171; --o-bad-soft: #450a0a;
  color-scheme: dark;
}
#price-watch-panel.is-open { display: flex; }
#price-watch-panel *, #price-watch-panel *::before, #price-watch-panel *::after { box-sizing: border-box; }
#price-watch-panel table, #price-watch-panel td, #price-watch-panel th, #price-watch-panel p,
#price-watch-panel h4, #price-watch-panel span, #price-watch-panel label, #price-watch-panel div {
  color: inherit; font-family: inherit; font-size: inherit; line-height: inherit;
}
#price-watch-panel .o-head {
  display: flex; align-items: center; gap: 8px; padding: 8px 10px;
  background: var(--o-bg-raise); border-bottom: 1px solid var(--o-line);
}
#price-watch-panel .o-brand { font-weight: 700; letter-spacing: .02em; color: var(--o-accent); }
#price-watch-panel .o-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--o-faint); flex: 0 0 auto; }
#price-watch-panel .o-dot.is-live { background: var(--o-go); }
#price-watch-panel .o-dot.is-warn { background: var(--o-warn); }
#price-watch-panel .o-dot.is-bad { background: var(--o-bad); }
#price-watch-panel .o-head-line { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--o-dim); }
#price-watch-panel .o-body { padding: 10px; overflow-y: auto; }
#price-watch-panel .o-tabs { display: flex; gap: 2px; padding: 6px 6px 0; background: var(--o-bg-raise); border-bottom: 1px solid var(--o-line); }
#price-watch-panel .o-tab {
  appearance: none; border: 0; border-bottom: 2px solid transparent; background: transparent; color: var(--o-dim);
  font: inherit; font-weight: 600; padding: 7px 11px; border-radius: 8px 8px 0 0; cursor: pointer;
}
#price-watch-panel .o-tab:hover { color: var(--o-text); background: var(--o-bg-sunk); }
#price-watch-panel .o-tab.is-on { color: var(--o-accent); border-bottom-color: var(--o-accent); background: var(--o-bg); }
#price-watch-panel .o-body > h4:first-child { margin-top: 0; }
/* Settings: one card per section */
#price-watch-panel .o-sec { margin-bottom: 10px; padding: 10px; border: 1px solid var(--o-line); border-radius: 10px; background: var(--o-bg-raise); }
#price-watch-panel .o-sec > h4:first-child { margin: 0 0 8px; font-size: 11px; color: var(--o-accent); }
#price-watch-panel h4 { margin: 14px 0 4px; font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: .05em; color: var(--o-faint); }
#price-watch-panel .o-scroll { overflow-x: auto; }
/* Watch tab: only the watched list scrolls, the rest stays in view */
#price-watch-panel .o-body.is-watch, #price-watch-panel .o-body.is-flip { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; overflow: hidden; }
#price-watch-panel .o-body.is-watch > *, #price-watch-panel .o-body.is-flip > * { flex: 0 0 auto; }
#price-watch-panel .o-body.is-watch > .o-list, #price-watch-panel .o-body.is-flip > .o-list { flex: 1 1 auto; min-height: 110px; overflow-y: auto; }
/* Flipping tab: its two lists share the space; the tab scrolls only when they are at their minimum */
#price-watch-panel .o-body.is-flip { overflow-y: auto; }
/* the opportunities are what you watch: the walls, only informative, keep a short list */
#price-watch-panel .o-body.is-flip > .o-list.o-walls { flex: 0 1 auto; max-height: 150px; min-height: 80px; }
#price-watch-panel .o-list thead th { position: sticky; top: 0; z-index: 1; background: var(--o-bg); }
#price-watch-panel table { width: 100%; border-collapse: collapse; font-size: 12px; }
#price-watch-panel th { text-align: left; font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: .05em; color: var(--o-faint); padding: 6px 8px; border-bottom: 1px solid var(--o-line); white-space: nowrap; }
#price-watch-panel td { padding: 7px 8px; border-bottom: 1px solid var(--o-line); vertical-align: middle; }
#price-watch-panel tbody tr:last-child td { border-bottom: 0; }
#price-watch-panel .num { text-align: right; font-variant-numeric: tabular-nums; }
#price-watch-panel .o-sub { display: block; font-size: 10px; color: var(--o-faint); }
#price-watch-panel .go { color: var(--o-go); font-weight: 600; }
#price-watch-panel tr.is-new td { background: rgba(16, 185, 129, .12); }
#price-watch-panel .o-risk, #${BAR_ID} .o-risk { display: inline-block; padding: 0 6px; border: 1px solid currentColor; border-radius: 999px;
  font-size: 10px; font-weight: 700; line-height: 16px; text-transform: uppercase; white-space: nowrap; vertical-align: middle; cursor: help; }
#price-watch-panel .o-risk.r-safe, #${BAR_ID} .o-risk.r-safe { color: #16a34a; }
#price-watch-panel .o-risk.r-risky, #${BAR_ID} .o-risk.r-risky { color: #ea8a0c; }
#price-watch-panel .o-risk.r-very, #${BAR_ID} .o-risk.r-very { color: #dc2626; }
#price-watch-panel .o-risk.r-contest, #${BAR_ID} .o-risk.r-contest { color: #7c93ad; }
/* a tap shows the reasons (no hover on Torn PDA) */
#price-watch-panel .o-risk.is-shown, #${BAR_ID} .o-risk.is-shown { white-space: normal; border-radius: 8px; }
#price-watch-panel .o-risk.is-shown::after, #${BAR_ID} .o-risk.is-shown::after { content: ": " attr(title); text-transform: none; font-weight: 400; }
#price-watch-panel a { color: var(--o-accent); }
#price-watch-panel a.o-best { color: inherit; text-decoration: underline; text-decoration-color: var(--o-line); text-underline-offset: 3px; }
#price-watch-panel a.o-best:hover { text-decoration-color: currentColor; }
#price-watch-panel .o-empty { padding: 16px 10px; text-align: center; color: var(--o-faint); }
#price-watch-panel button.o-btn {
  appearance: none; font: inherit; font-weight: 600; cursor: pointer; padding: 6px 12px; border-radius: 8px;
  border: 1px solid var(--o-line); background: var(--o-bg-raise); color: var(--o-text);
}
#price-watch-panel button.o-btn:hover { border-color: var(--o-accent); color: var(--o-accent); }
#price-watch-panel button.o-btn.is-primary { background: var(--o-accent); border-color: var(--o-accent); color: #fff; }
#price-watch-panel button.o-icon { appearance: none; border: 0; background: transparent; color: var(--o-dim); padding: 4px 6px; border-radius: 6px; cursor: pointer; }
#price-watch-panel button.o-icon:hover { background: var(--o-bg-sunk); color: var(--o-accent); }
#price-watch-panel button.o-cash { padding: 0 2px; font-size: 12px; line-height: 1; opacity: .7; transition: opacity .15s, transform .15s; }
#price-watch-panel button.o-cash:hover { background: none; opacity: 1; transform: scale(1.25); }
#price-watch-panel button.o-link { appearance: none; border: 0; background: transparent; font: inherit; font-size: 11px; color: var(--o-accent); cursor: pointer; text-decoration: underline; }
#price-watch-panel input[type=text], #price-watch-panel input[type=number], #price-watch-panel input[type=password], #price-watch-panel select {
  font: inherit; padding: 5px 7px; border-radius: 7px; border: 1px solid var(--o-line);
  background: var(--o-bg); color: var(--o-text); max-width: 100%; min-width: 0;
}
#price-watch-panel textarea.o-share {
  display: block; width: 100%; margin-top: 8px; font: 11px/1.4 ui-monospace, Consolas, monospace; padding: 6px 7px;
  border-radius: 7px; border: 1px solid var(--o-line); background: var(--o-bg); color: var(--o-text); resize: vertical;
}
#price-watch-panel input.o-max, #price-watch-panel input.o-flipv { width: 6.5em; text-align: right; }
#price-watch-panel .o-cats { display: flex; flex-wrap: wrap; gap: 4px 12px; font-size: 12px; }
#price-watch-panel .o-check { display: flex; align-items: center; gap: 6px; margin-top: 10px; font-size: 12px; cursor: pointer; }
#price-watch-panel .o-cats label { display: inline-flex; align-items: center; gap: 4px; cursor: pointer; }
#price-watch-panel input[name=value] { width: 7em; }
/* no +1/-1 arrows on prices */
#price-watch-panel input[type=number] { -moz-appearance: textfield; appearance: textfield; }
#price-watch-panel input[type=number]::-webkit-inner-spin-button,
#price-watch-panel input[type=number]::-webkit-outer-spin-button { -webkit-appearance: none; margin: 0; }
#price-watch-panel .o-mode { display: inline-flex; align-items: center; gap: 4px; }
#price-watch-panel .o-seg { display: inline-flex; flex: 0 0 auto; border: 1px solid var(--o-line); border-radius: 7px; overflow: hidden; }
#price-watch-panel .o-seg button {
  appearance: none; border: 0; background: var(--o-bg); color: var(--o-dim); font: inherit; font-size: 11px;
  font-weight: 600; padding: 5px 6px; cursor: pointer;
}
#price-watch-panel .o-seg button + button { border-left: 1px solid var(--o-line); }
#price-watch-panel .o-seg button:hover { color: var(--o-accent); }
#price-watch-panel .o-seg button.is-on { background: var(--o-accent); color: #fff; }
#price-watch-panel input:focus-visible, #price-watch-panel button:focus-visible { outline: 2px solid var(--o-accent); outline-offset: 1px; }
#price-watch-panel .o-acts { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin-top: 10px; }
#price-watch-panel .o-grow { flex: 1 1 auto; }
#price-watch-panel .o-add { margin: 0 0 10px; }
#price-watch-panel h4.o-h-pick { display: flex; align-items: center; gap: 8px; }
#price-watch-panel h4.o-h-pick select { flex: 0 1 auto; min-width: 0; text-transform: none; letter-spacing: 0; font-size: 12px; font-weight: 600; color: var(--o-text); }
#price-watch-panel .o-note { margin: 10px 0 0; font-size: 11px; color: var(--o-dim); }
#price-watch-panel .o-note.o-first { margin: 0 0 6px; }
/* Settings: one line per setting, label on the left, field on the right */
#price-watch-panel .o-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 8px; font-size: 11px; color: var(--o-dim); }
#price-watch-panel .o-banner { margin-bottom: 10px; padding: 8px 10px; border-radius: 8px; background: var(--o-bad-soft); color: var(--o-bad); font-size: 12px; }
#${LAUNCHER_ID} { list-style: none; display: inline-flex; width: 34px; height: 34px; margin: 0; padding: 0; background: none; }
#${LAUNCHER_ID}.is-floating { position: fixed; right: 18px; bottom: 18px; z-index: 2147483645; }
#${LAUNCHER_ID} button {
  all: unset; display: inline-flex; align-items: center; justify-content: center; width: 34px; height: 34px;
  border-radius: 7px; color: #7d858f; cursor: pointer;
}
#${LAUNCHER_ID} button:hover, #${LAUNCHER_ID} button[aria-expanded="true"] { color: #0d9488; background: rgba(13,148,136,.12); }
#${LAUNCHER_ID} svg { width: 20px; height: 20px; }
#${BAR_ID} { --oa-bg: #fff; --oa-line: #dde3e9; --oa-dim: #4a5763; --oa-accent: #0d9488;
  position: sticky; top: 0; z-index: 50; box-sizing: border-box; width: 100%; margin: 0 0 8px;
  padding: 8px 10px; border: 1px solid var(--oa-line); border-radius: 10px; background: var(--oa-bg);
  color: #10161c; font: 13px/1.4 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
#${BAR_ID}.o-dark { --oa-bg: #171d24; --oa-line: #2c3742; --oa-dim: #b3c0cd; --oa-accent: #2dd4bf; color: #e7edf3; }
#${BAR_ID} .oa-line { display: flex; gap: 8px; align-items: baseline; margin-bottom: 6px; }
#${BAR_ID} .oa-brand { font-weight: 700; font-size: 11px; color: var(--oa-accent); }
#${BAR_ID} .oa-note { font-size: 12px; color: var(--oa-dim); flex: 1; }
#${BAR_ID} .oa-margin { font-weight: 700; color: var(--oa-accent); }
#${BAR_ID} .oa-x { background: none; border: 0; color: var(--oa-dim); font-size: 18px; line-height: 1; cursor: pointer; }
#${BAR_ID} a.oa-go { display: flex; align-items: center; justify-content: center; box-sizing: border-box;
  width: 100%; min-height: 44px; padding: 6px 10px; border-radius: 8px; border: 1px solid var(--oa-accent);
  background: var(--oa-accent); color: #171d24; /* the dark bar background: 9.1:1 on the dark accent, 4.5:1 on the light one (WCAG AA) */ font-size: 15px; font-weight: 700; text-align: center;
  text-decoration: none; }`;

  // ---------- start ----------

  const style = document.createElement("style");
  style.textContent = CSS;
  (document.head || document.documentElement).appendChild(style);
  new MutationObserver(() => { ensureLauncher(); cashCheck(); }).observe(document.documentElement, { childList: true, subtree: true });
  ensureLauncher();
  noteTrade();
  window.addEventListener("hashchange", noteTrade);
  if (open) render();  // reopen the panel if it was open on the previous page
  document.addEventListener("click", (e) => e.target.closest?.(".o-risk")?.classList.toggle("is-shown"));
  setInterval(() => { poll(); paintBar(); cashCheck(); }, TICK_MS);
  poll();
})();
