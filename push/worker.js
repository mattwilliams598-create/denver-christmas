// Denver Christmas notifications: a Cloudflare Worker.
// Phones sign up here (POST /sub). Every 5 minutes it reads the live app and sends
// time-to-leave reminders, flight updates for pickups, a morning heads-up and (when
// switched on) plan changes. Needs a KV namespace bound as PUSH and a cron trigger "*/5 * * * *".
// Its signing key is made on first use and kept in that KV namespace, so this file holds no secrets.

const SITE = "https://mattwilliams598-create.github.io/denver-christmas/";
const RSVP_URL = "https://script.google.com/macros/s/AKfycbzyz1AaU2JNGSWBmAOZGQMpZM1GEPRp2QDMIbKDkMhigQcempEDI55eZGKoxbkp98wp/exec";
const TOMTOM_KEY = "5DKWApabDEYXNEbeJil2Ysak2Eiw3Z5Q";

const PLAN_CHANGES = false;          // switch to true to send plan-change notifications
const MORNING = "07:30", MORNING_LAST_DAY = "06:30";
const PUSH_HOSTS = /(^|\.)(push\.apple\.com|fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/;

export default {
  async fetch(req, env) {
    const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET,POST,OPTIONS", "Access-Control-Allow-Headers": "Content-Type" };
    const out = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...cors, "Content-Type": "application/json" } });
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const path = new URL(req.url).pathname.replace(/\/+$/, "");
    if (req.method === "GET") {
      if (!env.PUSH) return out({ ok: false, error: "KV namespace PUSH is not bound yet" });
      const subs = await listSubs(env);
      if (path.endsWith("/key")) return out({ key: (await vapid(env)).pub });
      return out({ ok: true, app: "Denver Christmas notifications", phones: subs.length, people: [...new Set(subs.map(s => s.n))].sort() });
    }
    if (req.method !== "POST" || !env.PUSH) return out({ ok: false }, 400);
    let b; try { b = JSON.parse(await req.text()); } catch (e) { return out({ ok: false, error: "bad json" }, 400); }
    if (path.endsWith("/try")) return tryHeaders(env, b, out);
    const s = b.sub || {}, ep = s.endpoint || b.endpoint || "";
    let host = ""; try { host = new URL(ep).hostname; } catch (e) {}
    if (!/^https:/.test(ep) || !PUSH_HOSTS.test(host)) return out({ ok: false, error: "unknown push service" }, 400);
    const key = "sub:" + await sha(ep);
    if (path.endsWith("/unsub")) { await env.PUSH.delete(key); return out({ ok: true }); }
    if (path.endsWith("/test")) {
      const hit = (await env.PUSH.getWithMetadata(key)).metadata;
      if (!hit) return out({ ok: false, error: "not signed up" }, 404);
      const st = await sendTo(env, hit, { title: "Notifications are on", body: "You'll get a heads-up when it's time to leave, plus a morning note with the day's plan.", tag: "test", url: SITE + "#today", ttl: 600, urgency: "high" });
      return out({ ok: st >= 200 && st < 300, status: st });
    }
    if (path.endsWith("/sub")) {
      const k = s.keys || {};
      if (!k.p256dh || !k.auth) return out({ ok: false, error: "missing keys" }, 400);
      const p = b.prefs || {};
      const meta = { e: ep, k: k.p256dh, a: k.auth, n: String(b.name || "").slice(0, 40), p: { leave: p.leave !== false, flights: p.flights !== false, morning: p.morning !== false, plans: p.plans !== false }, t: Date.now() };
      await env.PUSH.put(key, "1", { metadata: meta });
      return out({ ok: true });
    }
    return out({ ok: false }, 404);
  },
  async scheduled(evt, env, ctx) { ctx.waitUntil(run(env, evt && evt.scheduledTime ? evt.scheduledTime : Date.now())); }
};

async function tryHeaders(env, b, out) {   // header experiments, sent only to phones already signed up under that name
  const name = String(b.name || ""), to = (await listSubs(env)).filter(x => x.n === name);
  const tries = [
    { title: "", body: "Test 1 of 2: no title. Leave by 4:25 PM for the 5 PM start. About 24 min in traffic from the Airbnb.", tag: "try1" },
    { title: "Denver Xmas", body: "Test 2 of 2: title is the app's name. Leave by 4:25 PM for the 5 PM start.", tag: "try2" }
  ];
  const res = [];
  for (const s of to) for (const m of tries) res.push(await sendTo(env, s, { ...m, url: SITE + "#today", ttl: 600, urgency: "high" }));
  return out({ ok: res.length > 0, sent: res });
}

/* ---------- the every-5-minutes run ---------- */
export async function run(env, now) {
  const L = local(now), log = [];
  if (L.date > "2026-12-25") return log;
  if (L.date < "2026-12-17" && !PLAN_CHANGES) return log;
  const subs = await listSubs(env);
  if (!subs.length) return log;
  const T = await tripData();
  if (!T) return log;
  const st = JSON.parse((await env.PUSH.get("state")) || "{}");
  st.sent = st.sent || {}; st.fl = st.fl || {}; st.geo = st.geo || {};
  let dirty = false;
  const msgs = [];
  const people = T.people || [], byName = Object.fromEntries(people.map(p => [p.name, p]));
  const x = (T.days || []).find(d => d.date === L.date);
  const lazy = {};
  const rsvp = async () => lazy.rs || (lazy.rs = fetch(RSVP_URL + "?t=" + now).then(r => r.json()).catch(() => ({})));
  const live = async () => lazy.live || (lazy.live = fetch(SITE + "live.json?t=" + now).then(r => r.json()).catch(() => ({ flights: {} })));
  const nm = async s => { const j = await rsvp(), pr = j.profiles || {}; return String(s).replace(/\b([A-Z][a-z]+)\b/g, w => (pr[w] && pr[w].name) || w); };
  const hereAt = (date, hm) => people.filter(p => !p.inDate || at(date, hm) >= at(p.inDate, p.inAt)).map(p => p.name);
  const goingTo = async (x, e) => { const j = await rsvp(), outs = new Set(((j.out || {})[x.date + "|" + e.label]) || []); return hereAt(x.date, e.at || "12:00").filter(n => !outs.has(n)); };

  if (x) {
    // 1. morning heads-up
    const isLast = x.date === T.days[T.days.length - 1].date, mt = isLast ? MORNING_LAST_DAY : MORNING;
    if (L.hm >= mt && L.hm < "11:00" && !st.sent["am|" + x.date]) {
      const plan = await nm(dayPlan(x.ev.filter(e => !e.at || e.at > mt)));
      let wx = "";
      if (x.wx && x.wx.lat) try {
        const w = await (await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${x.wx.lat}&longitude=${x.wx.lon}&daily=temperature_2m_max,temperature_2m_min,weather_code&temperature_unit=fahrenheit&timezone=America%2FDenver&forecast_days=1`)).json();
        const hi = Math.round(w.daily.temperature_2m_max[0]), lo = Math.round(w.daily.temperature_2m_min[0]);
        const away = x.wx.n && x.wx.n !== "Westminster" ? `In ${x.wx.n}: ` : "";
        const sky = skyWord(w.daily.weather_code[0]);
        wx = ` ${away}${away ? sky.toLowerCase() : sky}, high ${hi}°, low ${lo}°.${lo <= 10 ? " Dress warm." : ""}`;
      } catch (e) {}
      msgs.push({ id: "am|" + x.date, pref: "morning", names: hereAt(x.date, mt), title: isLast ? "Merry Christmas" : "Today: " + x.t, body: plan + wx, tag: "am", url: SITE + "#today", ttl: 3 * 3600, urgency: "normal" });
    }

    // 2. time to leave (regular plans and the airport run)
    for (const e of x.ev) {
      if (!e.at || e.who) continue;
      const evT = at(x.date, e.at);
      if (/^Leave for/i.test(e.label)) {
        const lt = evT;
        if (now >= lt - 12 * 6e4 && now < lt + 3 * 6e4) {
          const left = Math.max(0, Math.round((lt - now) / 6e4));
          msgs.push({ id: "lv|" + x.date + "|" + e.label, pref: "leave", names: hereAt(x.date, e.at), title: e.label, body: left >= 2 ? `Out the door in ${left} min, at ${clock(e.at)}.` : `Time to head out. Safe travels!`, tag: "lv", url: SITE + "#today", ttl: 900, urgency: "high" });
        }
        continue;
      }
      if (!e.drive || !e.place) continue;
      const buf = e.buf || 0;
      if (now > evT || now < evT - (e.drive + buf + 50) * 6e4) continue;   // only near the time
      const going = await goingTo(x, e);
      const groups = {};
      for (const n of going) { const o = e.from === "home" ? ((byName[n] && byName[n].stay) || "home") : e.from; (groups[o] = groups[o] || []).push(n); }
      for (const [o, names] of Object.entries(groups)) {
        const id = "lv|" + x.date + "|" + e.label + "|" + o;
        if (st.sent[id]) continue;
        let mins = e.drive, inTraffic = false;
        const g0 = Object.keys(st.geo).length;
        try { mins = Math.max(1, Math.round(await routeMins(T, st, o, e.place))); inTraffic = true; } catch (err) {}
        if (Object.keys(st.geo).length !== g0) dirty = true;
        const lt = Math.floor((evT - (mins + buf) * 6e4) / 3e5) * 3e5;
        if (now < lt - 12 * 6e4 || now >= lt + 4 * 6e4) continue;
        const left = Math.round((lt - now) / 6e4);
        msgs.push({ id, pref: "leave", names, title: e.label, body: `${left >= 2 ? `Leave by ${clock(hhmm(lt))}` : `Time to leave`} for the ${clock(e.at)} start. About ${dur(mins)}${inTraffic ? " in traffic" : ""} from ${fromName(T, o)}.`, tag: "lv", url: SITE + "#today", ttl: 900, urgency: "high" });
      }
    }

    // 3. airport pickups: leave when the flight lands (the app's rule)
    const lv = await live();
    const pickups = {};
    for (const e of x.ev.filter(e => e.who && e.at && e.drive)) {
      const f = (T.flights || []).find(f => f.who === e.who && f.inDate === x.date) || {};
      const v = f.inFlight ? (lv.flights || {})[f.inFlight + "@" + x.date] : null;
      const land = v && v.est ? v.est : e.at;
      const k = x.date + "|" + land + "|" + e.from;
      (pickups[k] = pickups[k] || { land, e, who: [], fns: [], f }).who.push(e.who);
      if (f.inFlight) pickups[k].fns.push(f.inFlight);
    }
    for (const [k, pk] of Object.entries(pickups)) {
      const lt = at(x.date, pk.land), id = "pk|" + k;
      if (st.sent[id] || now < lt - 12 * 6e4 || now >= lt + 4 * 6e4) continue;
      const names = pickupNames(T, x, pk.f, pk.e).filter(n => hereAt(x.date, pk.land).includes(n));
      const ppl = pk.who.flatMap(w => w.split(" and ")), who = await nm(listN(ppl));
      const left = Math.round((lt - now) / 6e4);
      msgs.push({ id, pref: "leave", names, title: "Airport pickup", body: `${who} land${ppl.length > 1 ? "" : "s"} at ${clock(pk.land)}. ${left >= 2 ? `Head to DEN in ${left} min` : "Head to DEN now"}. It's about ${dur(pk.e.drive)} away.`, tag: "pk", url: SITE + "#today", ttl: 1800, urgency: "high" });
    }

    // 4. flight updates for the people doing pickups
    for (const f of (T.flights || []).filter(f => f.inDate === x.date && f.inFlight)) {
      const key = f.inFlight + "@" + x.date, v = (lv.flights || {})[key];
      if (!v || !v.status) continue;
      const prev = st.fl[key] || {}, s = v.status.toLowerCase(), sched = v.sched || f.inAt, est = v.est || "";
      const e = x.ev.find(e => e.who === f.who) || { from: "home" };
      const names = pickupNames(T, x, f, e);
      const num = "Southwest " + f.inFlight.replace(/^WN/, ""), who = await nm(f.who), pl = / and /.test(f.who);
      const note = v.note ? " " + v.note.replace(/\.$/, "") + "." : "";
      let m = null;
      if (/cancel|divert/.test(s) && prev.s !== s) m = { title: `${num} ${s.includes("cancel") ? "cancelled" : "diverted"}`, body: `${who}'s flight was ${s.includes("cancel") ? "cancelled" : "diverted"}.${note} Check in with ${pl ? "them" : who} for the new plan.` };
      else if (/landed|arrived/.test(s) && !/landed|arrived/.test(prev.s || "")) m = { title: `${who} landed`, body: `${num} landed at DEN${est ? " at " + clock(est) : ""}.` };
      else if (est && Math.abs(mins(est) - mins(sched)) >= 15 && (!prev.e || Math.abs(mins(est) - mins(prev.e)) >= 15) && !/landed|arrived/.test(s)) {
        const late = mins(est) - mins(sched);
        m = { title: `${num} ${late > 0 ? "delayed" : "running early"}`, body: `${who} now land${pl ? "" : "s"} at ${clock(est)}, ${Math.abs(late)} min ${late > 0 ? "late" : "early"}.${note}` };
      }
      if (m) { msgs.push({ id: "fl|" + key + "|" + s + "|" + est, pref: "leave", names, ...m, tag: "fl-" + f.inFlight, url: SITE + "#today", ttl: 3600, urgency: "high" }); st.fl[key] = { s, e: est }; dirty = true; }
      else if (!prev.s) { st.fl[key] = { s, e: est }; dirty = true; }
    }
  }

  // 5. plan changes (kept up to date even while switched off, so turning it on doesn't replay old edits)
  const snap = {};
  for (const d of T.days || []) if (d.date >= L.date) for (const e of d.ev) snap[d.date + "|" + e.label] = e.at || e.when || "";
  if (!st.plan) { st.plan = snap; dirty = true; }
  else {
    const ch = [];
    for (const [k, v] of Object.entries(snap)) { const [d, l] = k.split("|"); if (!(k in st.plan)) ch.push(`${l} added, ${dayName(d)}${/^\d/.test(v) ? " at " + clock(v) : ""}`); else if (st.plan[k] !== v) ch.push(`${l} now ${/^\d/.test(v) ? clock(v) : v.toLowerCase()}, ${dayName(d)}`); }
    for (const k of Object.keys(st.plan)) { const [d, l] = k.split("|"); if (d >= L.date && !(k in snap)) ch.push(`${l} removed, ${dayName(d)}`); }
    if (ch.length) {
      if (PLAN_CHANGES) msgs.push({ id: "pl|" + now, pref: "plans", names: people.map(p => p.name), title: ch.length > 1 ? "Plan changes" : "Plan change", body: ch.slice(0, 3).join(". ") + (ch.length > 3 ? `, and ${ch.length - 3} more.` : "."), tag: "pl", url: SITE + "#week", ttl: 6 * 3600, urgency: "normal" });
      st.plan = snap; dirty = true;
    }
  }

  // send
  for (const m of msgs) {
    if (st.sent[m.id]) continue;
    st.sent[m.id] = now; dirty = true;
    const to = subs.filter(s => m.names.includes(s.n) && s.p && s.p[m.pref] !== false);
    for (const s of to) { const code = await sendTo(env, s, m); log.push(`${m.id} -> ${s.n}: ${code}`); }
    if (!to.length) log.push(`${m.id} -> nobody signed up`);
  }
  for (const [k, t] of Object.entries(st.sent)) if (now - t > 3 * 864e5) { delete st.sent[k]; dirty = true; }
  if (dirty) await env.PUSH.put("state", JSON.stringify(st));
  return log;
}

/* ---------- trip data, read from the live app ---------- */
async function tripData() {
  try {
    const html = await (await fetch(SITE + "index.html?t=" + Date.now(), { cf: { cacheTtl: 60 } })).text();
    const m = html.match(/<script type="application\/json" id="trip">([\s\S]*?)<\/script>/);
    return m ? JSON.parse(m[1]) : null;
  } catch (e) { return null; }
}
function pickupNames(T, x, f, e) {
  const ppl = T.people || [];
  if (f && ppl.some(p => p.name === f.pickup)) return [f.pickup];
  if (f && /rental/i.test(f.pickup || "")) return ppl.filter(p => p.stay === "home").map(p => p.name);
  const from = e && e.from && e.from !== "home" ? e.from : "home";
  return ppl.filter(p => p.stay === from).map(p => p.name);
}
const FROMNAME = { home: "the house", airbnb: "the Airbnb", hotel: "the hotel", casa: "Casa Bonita", goldenmill: "the Golden Mill", acreage: "Acreage" };
function fromName(T, o) { return FROMNAME[o] || ((T.places || {})[o] || {}).name || o; }
async function geocode(T, st, pid) {
  const q = T.places[pid].q;
  if (st.geo[q]) return st.geo[q];
  const p = ((await (await fetch(`https://api.tomtom.com/search/2/geocode/${encodeURIComponent(q)}.json?key=${TOMTOM_KEY}&limit=1&countrySet=US`)).json()).results || [])[0];
  if (!p) throw new Error("geocode");
  return (st.geo[q] = p.position);
}
async function routeMins(T, st, a, b) {
  const A = await geocode(T, st, a), B = await geocode(T, st, b);
  const r = await fetch(`https://api.tomtom.com/routing/1/calculateRoute/${A.lat},${A.lon}:${B.lat},${B.lon}/json?key=${TOMTOM_KEY}&traffic=true&travelMode=car&routeType=fastest`);
  if (!r.ok) throw new Error("route");
  return (await r.json()).routes[0].summary.travelTimeInSeconds / 60;
}

/* ---------- time helpers (Denver is UTC-7 all December) ---------- */
const at = (date, hm) => Date.parse(`${date}T${hm}:00-07:00`);
const local = t => { const s = new Date(t - 7 * 36e5).toISOString(); return { date: s.slice(0, 10), hm: s.slice(11, 16) }; };
const hhmm = t => local(t).hm;
const mins = hm => { const [h, m] = hm.split(":").map(Number); return h * 60 + m; };
const clock = hm => { const [h, m] = hm.split(":").map(Number); return `${(h % 12) || 12}${m ? ":" + String(m).padStart(2, "0") : ""} ${h < 12 ? "AM" : "PM"}`; };
const dayName = d => new Date(d + "T12:00:00Z").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" }).replace(",", "");
const COMMON = /^(Lunch|Dinner|Early|Visit|Worship|Tea|Rest|Take|Settle|Leave|Breakfast|Drinks|Coffee|Everyone)\b/;
const dur = m => m < 60 ? `${m} min` : `${Math.floor(m / 60)} hr${m % 60 ? " " + (m % 60) + " min" : ""}`;
const lc = l => COMMON.test(l) ? l[0].toLowerCase() + l.slice(1) : l;
function dayPlan(evs) {          // "Lunch at Casa Bonita at 11 AM, then Winter Park Gondola at 4 PM."
  const parts = [];
  for (let i = 0; i < evs.length && parts.length < 3; i++) {
    const e = evs[i];
    if (e.who && e.at) {         // arrivals at the same time read as one
      const who = [e.who]; while (evs[i + 1] && evs[i + 1].who && evs[i + 1].at === e.at) who.push(evs[++i].who);
      const ppl = who.flatMap(w => w.split(" and "));
      parts.push(`${listN(ppl)} land${ppl.length > 1 ? "" : "s"} at ${clock(e.at)}`); continue;
    }
    parts.push(e.label + (e.at ? " at " + clock(e.at) : ""));
  }
  const p = parts.map((t, i) => i ? lc(t) : t);
  return (p.length > 1 ? p.slice(0, -1).join(", ") + ", then " + p[p.length - 1] : p[0] || "A free day") + ".";
}
const skyWord = c => c === 0 ? "Sunny" : c <= 2 ? "Partly cloudy" : c === 3 ? "Cloudy" : c <= 48 ? "Foggy" : c <= 57 ? "Drizzle" : c <= 67 ? "Rain" : c <= 77 ? (c === 71 ? "Light snow" : c === 75 ? "Heavy snow" : "Snow") : c <= 82 ? "Showers" : c <= 86 ? "Snow showers" : "Storms";
const listN = a => a.length < 2 ? a.join("") : a.length === 2 ? a.join(" and ") : a.slice(0, -1).join(", ") + " and " + a[a.length - 1];

/* ---------- subscriptions ---------- */
async function listSubs(env) {
  const out = []; let cursor;
  do { const r = await env.PUSH.list({ prefix: "sub:", cursor }); for (const k of r.keys) if (k.metadata) out.push({ ...k.metadata, key: k.name }); cursor = r.list_complete ? null : r.cursor; } while (cursor);
  return out;
}
async function sendTo(env, s, m) {
  let code = 0;
  try {
    const r = await webPush(await vapid(env), { endpoint: s.e, p256dh: s.k, auth: s.a }, JSON.stringify({ title: m.title, body: m.body, tag: m.tag, url: m.url }), m.ttl || 3600, m.urgency || "normal");
    code = r.status;
    if (code === 404 || code === 410) await env.PUSH.delete(s.key || ("sub:" + await sha(s.e)));
  } catch (e) { code = -1; }
  return code;
}

/* ---------- Web Push (RFC 8291 aes128gcm + RFC 8292 VAPID) with Web Crypto ---------- */
const enc = new TextEncoder();
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = s => { s = s.replace(/-/g, "+").replace(/_/g, "/"); const b = atob(s + "===".slice((s.length + 3) % 4)); return Uint8Array.from(b, c => c.charCodeAt(0)); };
const cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
async function sha(s) { return [...new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s)))].map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 32); }
async function hkdf(salt, ikm, info, len) {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, len * 8));
}
let VAPID = null, signKey = null; const jwtCache = {};
async function vapid(env) {          // made once, then read from KV
  if (VAPID) return VAPID;
  let v = JSON.parse((await env.PUSH.get("vapid")) || "null");
  if (!v) {
    const k = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const j = await crypto.subtle.exportKey("jwk", k.privateKey);
    v = { pub: b64u(await crypto.subtle.exportKey("raw", k.publicKey)), jwk: { kty: j.kty, crv: j.crv, x: j.x, y: j.y, d: j.d } };
    await env.PUSH.put("vapid", JSON.stringify(v));
  }
  return (VAPID = v);
}
async function vapidHeader(v, endpoint) {
  const aud = new URL(endpoint).origin, t = Math.floor(Date.now() / 1000);
  const c = jwtCache[aud];
  if (c && c.exp - t > 600) return c.h;
  if (!signKey) signKey = await crypto.subtle.importKey("jwk", { ...v.jwk, ext: true }, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const exp = t + 3600;
  const unsigned = b64u(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" }))) + "." + b64u(enc.encode(JSON.stringify({ aud, exp, sub: SITE })));
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signKey, enc.encode(unsigned));
  const h = `vapid t=${unsigned}.${b64u(sig)}, k=${v.pub}`;
  jwtCache[aud] = { h, exp };
  return h;
}
export async function encrypt(p256dh, auth, payload, salt) {
  const ua = unb64u(p256dh), secret = unb64u(auth);
  const uaKey = await crypto.subtle.importKey("raw", ua, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const as = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPub = new Uint8Array(await crypto.subtle.exportKey("raw", as.publicKey));
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, as.privateKey, 256));
  const ikm = await hkdf(secret, shared, cat(enc.encode("WebPush: info\0"), ua, asPub), 32);
  salt = salt || crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, cat(enc.encode(payload), new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 16, 0]);
  return cat(salt, rs, new Uint8Array([asPub.length]), asPub, ct);
}
export async function webPush(v, sub, payload, ttl, urgency) {
  const body = await encrypt(sub.p256dh, sub.auth, payload);
  return fetch(sub.endpoint, { method: "POST", headers: { Authorization: await vapidHeader(v, sub.endpoint), "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: String(ttl), Urgency: urgency }, body });
}
