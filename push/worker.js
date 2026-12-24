// Denver Christmas notifications: a Cloudflare Worker.
// Phones sign up here (POST /sub). Every 5 minutes it reads the live app and sends
// time-to-leave reminders, flight updates for pickups, a morning heads-up and (when
// switched on) plan changes. Needs a KV namespace bound as PUSH and a cron trigger "*/5 * * * *".
// Its signing key is made on first use and kept in that KV namespace, so this file holds no secrets.
// It also serves GET /roads: live mountain-road conditions from COtrip for the app. That needs the
// COtrip API key as a Worker secret named COTRIP_KEY (Settings > Variables and Secrets > Add > Secret).
// And GET /flights: live status of the trip's Southwest flights, in the same shape live.json used to have.
// From FlightAware AeroAPI when a secret named FLIGHTAWARE_KEY is set, otherwise from AeroDataBox
// (through RapidAPI, secret AERODATABOX_KEY).
// And GET /wx: the National Weather Service forecast and alerts for each place on the trip (no key needed).
// And GET /drive: drive times between trip places from TomTom, for the app's "Leave by" times. Needs the TomTom key
// as a Worker secret named TOMTOM_KEY.

const SITE = "https://mattwilliams598-create.github.io/denver-christmas/";
const RSVP_URL = "https://script.google.com/macros/s/AKfycbwc49QzjGNTeacPN9oHQFNsR3L3eNKav01bQLPaVVoYDCZML_zuwL77i_DPk9xYBW-B/exec";
// TomTom (traffic): its key is a Worker secret named TOMTOM_KEY, never in this file, since this file is public
let TT_KEY = "", KV = null;
const ttKey = env => String(env.TOMTOM_KEY || "").trim().replace(/^["']|["']$/g, "");

const PLAN_CHANGES = false;          // switch to true to send plan-change notifications
const MORNING = "07:30", MORNING_LAST_DAY = "06:30";
const LEADER = "Matt";   // gets a trip-leader brief in place of the everyday morning heads-up
const PUSH_HOSTS = /(^|\.)(push\.apple\.com|fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/;

// COtrip feeds (key in ?apiKey=). A feed that fails is skipped.
// roadConditions gives one record per stretch of highway: routeName ("US 40"), name ("US 40, between
// Empire and Winter Park"), its two ends (primaryLatitude/Longitude, secondaryLatitude/Longitude) and
// currentConditions [{conditionDescription: "4s - wet in areas", updateTime: ms}, ...].
const COTRIP = "https://data.cotrip.org/api/v1/";
const COTRIP_FEEDS = { conditions: "roadConditions", alerts: "incidents", planned: "plannedEvents" };
// incidents is GeoJSON: properties.routeName ("US-40E"), type ("Maintenance Operations"), travelerInformationMessage,
// additionalImpacts ["Alternating Traffic", ...], laneImpacts, severity, lastUpdated (ISO).
// plannedEvents is the same shape as incidents, plus startTime / clearTime; only ones under way count.
// Every feed comes in pages of 100 with no "next" link, so fetchAll finds out how to ask for more (below).
// The two mountain drives. `over` lists the trip's places reached by crossing that road: a time-to-leave
// alert for a drive to one of them ends with the road report ("Berthoud Pass: icy spots, snow packed spots.").
// A road-conditions stretch counts when it's on the highway (COtrip calls US 36
// "US 36B"; "US-40E" style is fine too, but not CO 7 or US 34) and its name has one of `stretch`.
// An incident or planned event counts when it's on the highway and either inside `box` (south, west,
// north, east) or its message names one of `places`.
const ROADS = {
  // US 40 from I-70 at Empire over Berthoud Pass to Winter Park (COtrip stretch 491); not on past Winter Park
  "us40-berthoud": { name: "US-40 over Berthoud Pass", short: "Berthoud Pass", over: ["gondola", "hernandos"], hwy: /^\s*U\.?S\.?[ -]?(Hwy |Highway )?40[NSEW]?$/i, stretch: /empire|berthoud/i, places: /empire|berthoud pass|winter park/i, box: [39.74, -105.80, 39.91, -105.63] },
  // US 36 from Boulder through Lyons to Estes Park (COtrip stretches 382 and 503)
  "us36-estes": { name: "US-36 to Estes Park", short: "US-36", over: ["cherry", "estes", "rmnp"], hwy: /^\s*U\.?S\.?[ -]?(Hwy |Highway )?36[BNSEW]?$/i, stretch: /estes|lyons/i, places: /estes|lyons|pinewood|st\.? vrain/i, box: [40.10, -105.53, 40.39, -105.25] }
};
const ROADS_VERSION = "v7";   // shown in /roads; change it whenever this road code changes
const roadId = route => /US-?\s?40/i.test(route || "") ? "us40-berthoud" : /US-?\s?36/i.test(route || "") ? "us36-estes" : "";

// ONE-OFF BROADCAST (v-190): a message put in KV under "broadcast" ({title, body, url, tag}) goes to every signed-up phone on the next cron run, then is deleted
async function broadcastOnce(env) {
  if (!env.PUSH) return;
  const raw = await env.PUSH.get("broadcast"); if (!raw) return;
  await env.PUSH.delete("broadcast");
  let m; try { m = JSON.parse(raw); } catch (e) { return; }
  if (!m || !m.title) return;
  const subs = await listSubs(env);
  await Promise.all(subs.map(s => sendTo(env, s, { title: String(m.title).slice(0, 80), body: String(m.body || "").slice(0, 200), tag: m.tag || "broadcast", url: m.url || SITE, ttl: 3600, urgency: "high" })));
  await env.PUSH.put("broadcast:last", JSON.stringify({ at: Date.now(), sent: subs.length, title: m.title }), { expirationTtl: 86400 * 7 });
}
export default {
  async fetch(req, env, ctx) {
    TT_KEY = ttKey(env); KV = env.PUSH || null;
    const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET,POST,OPTIONS", "Access-Control-Allow-Headers": "Content-Type" };
    const out = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...cors, "Content-Type": "application/json" } });
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const path = new URL(req.url).pathname.replace(/\/+$/, "");
    if (req.method === "GET" && path.endsWith("/flights")) {
      const q = new URL(req.url).searchParams;
      if (q.has("test")) return out(await flightTest(env, q.get("test"), q.get("date"), q.get("dir")));   // e.g. ?test=WN2931&date=2026-11-29&dir=in
      return out(await flightsReport(env, Date.now()));
    }
    if (req.method === "GET" && path.endsWith("/flight")) {   // the app's Edit Flight: ?n=WN372&date=2026-12-17&dir=in
      const q = new URL(req.url).searchParams;
      return out(await flightCard(env, q.get("n"), q.get("date"), q.get("dir"), Date.now()));
    }
    if (req.method === "GET" && path.endsWith("/drive")) {   // e.g. ?a=home&b=casa or ?a=airbnb&b=casa&depart=2026-12-18T10:15:00-07:00
      const q = new URL(req.url).searchParams, r = await driveReport(env, q.get("a"), q.get("b"), q.get("depart"));
      return out(r, r.status || 200);
    }
    if (req.method === "GET" && path.endsWith("/geo")) {   // e.g. ?q=https://maps.app.goo.gl/... : where a link or address is, and how it was found
      const q = new URL(req.url).searchParams.get("q") || "";
      if (!okRef(q)) return out({ ok: false, error: "q should be a https link or an address" }, 400);
      try { return out({ ok: true, ...(await locate(q, TT_KEY, fetch, true)) }); } catch (e) { return out({ ok: false, error: String(e.message || e) }, 502); }
    }
    if (req.method === "GET" && path.endsWith("/widget")) return out(await widgetReport());   // the iPhone Home Screen widget: the edited schedule, small
    if (req.method === "GET" && path.endsWith("/wx")) return out(await wxReport(env, { noCache: new URL(req.url).searchParams.has("fresh") }));
    if (req.method === "GET" && path.endsWith("/roads")) {
      const debug = new URL(req.url).searchParams.has("debug");
      return out(await roadsReport(env, { debug }));
    }
    // CAMPBELL'S BLOWOUTS (v-189): whoever logs one tells everyone else; one notification per person per 30 seconds
    if (req.method === "POST" && path.endsWith("/blowout")) {
      let b = {}; try { b = JSON.parse(await req.text()); } catch (e) {}
      const name = String(b.name || "").trim().slice(0, 40), n = Math.max(0, Math.min(999, parseInt(b.n, 10) || 0));
      if (!/^[\p{L} .'’-]{1,40}$/u.test(name)) return out({ ok: false, error: "who?" }, 400);
      if (!env.PUSH) return out({ ok: false }, 500);
      const lk = "bo:last:" + name, now = Date.now(), last = +((await env.PUSH.get(lk)) || 0);
      if (now - last < 30000) return out({ ok: true, sent: 0, throttled: true });
      await env.PUSH.put(lk, String(now), { expirationTtl: 3600 });
      const subs = (await listSubs(env)).filter(s => s.n && s.n !== name);
      const m = { title: "💩 Campbell had a blowout", body: (n ? `Blowout #${n} of the trip. ` : "") + `${name} logged it.`, tag: "blowout", url: SITE + "#info", ttl: 900, urgency: "normal" };
      const job = Promise.all(subs.map(s => sendTo(env, s, m)));
      if (ctx && ctx.waitUntil) ctx.waitUntil(job); else await job;
      return out({ ok: true, sent: subs.length });
    }
    // FARTS (v-181): the record lives here, in D1, so a fart is saved, counted and announced in one step and the log always matches the notification
    if (path.endsWith("/farts") || path.endsWith("/fart") || path.endsWith("/fart/undo")) {
      if (!env.DB) return out({ ok: false, error: "no DB" }, 500);
      const list = async () => {
        const r = await env.DB.prepare("SELECT id, name, ts FROM farts WHERE gone = 0 ORDER BY ts DESC").all();
        const farts = (r.results || []).map(x => ({ id: x.id, name: x.name, ts: x.ts }));
        return { n: farts.length, farts };
      };
      if (req.method === "GET" && path.endsWith("/farts")) return out({ ok: true, ...(await list()) });
      if (req.method !== "POST") return out({ ok: false }, 405);
      let b = {}; try { b = JSON.parse(await req.text()); } catch (e) {}
      const name = String(b.name || "").trim().slice(0, 40), id = String(b.id || "");
      if (!/^[\p{L} .'’-]{1,40}$/u.test(name)) return out({ ok: false, error: "who?" }, 400);
      if (!/^[a-z0-9]{4,16}$/.test(id)) return out({ ok: false, error: "id?" }, 400);
      if (path.endsWith("/fart/undo")) {
        await env.DB.prepare("UPDATE farts SET gone = 1 WHERE id = ? AND name = ?").bind(id, name).run();
        return out({ ok: true, ...(await list()) });
      }
      const now = Date.now(), t0 = +b.t || now, ts = t0 > Date.parse("2026-12-01") && t0 <= now + 120000 ? Math.floor(t0) : now;
      const ins = await env.DB.prepare("INSERT OR IGNORE INTO farts (id, name, ts, src) VALUES (?, ?, ?, ?)").bind(id, name, ts, b.quiet ? "late" : "app").run();
      const L = await list(), fresh = ins.meta && ins.meta.changes > 0;
      // tell everyone else, unless it's a repeat of one already saved, it was tapped more than 10 minutes ago (a phone catching up), or this person farted under 15 seconds ago
      let sent = 0;
      if (fresh && !b.quiet && now - ts < 600000 && env.PUSH && L.n % 100 === 0) {   // a milestone (every 100th): everyone, the farter too, no throttle (v-190)
        const subs = await listSubs(env);
        const m = { title: `🎉 Fart #${L.n}!`, body: `${name} did the honors. Open the app to celebrate.`, tag: "fart-ms", url: SITE + "#today", ttl: 3600, urgency: "high" };
        const job = Promise.all(subs.map(s => sendTo(env, s, m)));
        if (ctx && ctx.waitUntil) ctx.waitUntil(job); else await job;
        sent = subs.length;
      } else if (fresh && !b.quiet && now - ts < 600000 && env.PUSH) {
        const lk = "fart:last:" + name, last = +((await env.PUSH.get(lk)) || 0);
        if (now - last >= 15000) {
          await env.PUSH.put(lk, String(now), { expirationTtl: 3600 });
          const subs = (await listSubs(env)).filter(s => s.n && s.n !== name);
          const m = { title: "💨 " + name + " farted", body: `That's fart #${L.n} of the trip.`, tag: "fart", url: SITE + "#info", ttl: 900, urgency: "normal" };
          const job = Promise.all(subs.map(s => sendTo(env, s, m)));
          if (ctx && ctx.waitUntil) ctx.waitUntil(job); else await job;
          sent = subs.length;
        }
      }
      return out({ ok: true, sent, ...L });
    }
    if (req.method === "GET") {
      if (!env.PUSH) return out({ ok: false, error: "KV namespace PUSH is not bound yet" });
      if (path.endsWith("/key")) return out({ key: (await vapid(env)).pub });
      const subs = await listSubs(env);
      return out({ ok: true, app: "Denver Christmas notifications", phones: subs.length, people: [...new Set(subs.map(s => s.n))].sort() });
    }
    if (req.method !== "POST" || !env.PUSH) return out({ ok: false }, 400);
    let b; try { b = JSON.parse(await req.text()); } catch (e) { return out({ ok: false, error: "bad json" }, 400); }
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
      const meta = { e: ep, k: k.p256dh, a: k.auth, n: String(b.name || "").slice(0, 40), p: { leave: p.leave !== false, flights: p.flights !== false, ready: p.ready === true, morning: p.morning !== false, plans: p.plans !== false }, t: Date.now() };
      await env.PUSH.put(key, "1", { metadata: meta });
      return out({ ok: true });
    }
    return out({ ok: false }, 404);
  },
  async scheduled(evt, env, ctx) { TT_KEY = ttKey(env); KV = env.PUSH || null; ctx.waitUntil(run(env, evt && evt.scheduledTime ? evt.scheduledTime : Date.now())); ctx.waitUntil(broadcastOnce(env)); }
};

/* ---------- new ideas under "More to do": a heads-up for Matt only ---------- */
async function ideaAlerts(env, now, log, all) {
  const subs = all.filter(s => s.n === LEADER);
  if (!subs.length) return;
  const j = await fetch(RSVP_URL + "?t=" + now).then(r => r.json());
  if (!j || !Array.isArray(j.ideas)) return;
  const ids = j.ideas.map(i => i.id), seen = JSON.parse((await env.PUSH.get("ideas:seen")) || "null");
  if (seen) for (const i of j.ideas) {
    if (seen.includes(i.id) || i.by === LEADER) continue;
    const pr = j.profiles || {}, by = (pr[i.by] && pr[i.by].name) || i.by, note = String(i.note || "").replace(/[.!?]+$/, "");
    const m = { title: "New idea: " + i.title, body: `${by} added it to More to do.${note ? " " + note + "." : ""}${i.link ? "\n" + i.link : ""}`, tag: "idea-" + i.id, url: SITE + "#bookings", ttl: 86400, urgency: "normal" };
    for (const s of subs) log.push(`idea ${i.id} -> ${s.n}: ${await sendTo(env, s, m)}`);
  }
  if (!seen || ids.join() !== seen.join()) await env.PUSH.put("ideas:seen", JSON.stringify(ids));
}

/* ---------- the every-5-minutes run ---------- */
export async function run(env, now) {
  const L = local(now), log = [];
  if (L.date > "2026-12-25") return log;
  const subs = await listSubs(env);   // one read of the sign-up list per run (KV's free plan allows 1,000 list calls a day)
  if (!subs.length) return log;
  await ideaAlerts(env, now, log, subs).catch(() => {});
  if (L.date < "2026-12-17" && !PLAN_CHANGES) return log;
  const T = await tripData();
  if (!T) return log;
  // the schedule as edited in the app (the sheet's Plans tab), so reminders follow changes
  const rs0 = await fetch(RSVP_URL + "?t=" + now).then(r => r.json()).catch(() => null);
  if (rs0 && rs0.plans) try { mergePlans(T.days || [], rs0.plans); } catch (e) {}
  if (rs0 && rs0.plans) try { flightEdits(T, rs0.plans); } catch (e) {}   // flight numbers, times and pickups as edited in the app
  const STAY = rs0 && rs0.plans ? tripEdits(T, rs0.plans) : {};   // where a moved place to stay is now
  const st = JSON.parse((await env.PUSH.get("state")) || "{}");
  st.sent = st.sent || {}; st.fl = st.fl || {}; st.geo = st.geo || {};
  let dirty = false;
  const msgs = [];
  const people = [...(T.people || [])], byName = Object.fromEntries(people.map(p => [p.name, p]));
  const x = (T.days || []).find(d => d.date === L.date);
  const lazy = { rs: rs0 ? Promise.resolve(rs0) : null };
  const rsvp = async () => lazy.rs || (lazy.rs = fetch(RSVP_URL + "?t=" + now).then(r => r.json()).catch(() => ({})));
  // live flight status: the flight API first, with live.json (the hourly backup) filling any flight it hasn't got
  const live = async () => lazy.live || (lazy.live = (async () => {
    const a = await flightsReport(env, now, T).catch(() => ({ flights: {} }));
    const b = await fetch(SITE + "live.json?t=" + now).then(r => r.json()).catch(() => ({}));
    return { ...a, flights: { ...((b && b.flights) || {}), ...(a.flights || {}) } };
  })());
  const nm = async s => { const j = await rsvp(), pr = j.profiles || {}; return String(s).replace(/\b([A-Z][a-z]+)\b/g, w => (pr[w] && pr[w].name) || w); };
  const withGuests = async () => {   // people who added themselves in the app (stored with their profile, with a stay)
    if (lazy.g) return; lazy.g = 1;
    const pr = (await rsvp()).profiles || {};
    for (const [n, v] of Object.entries(pr)) if (v && v.stay && v.stay !== "gone" && !byName[n]) { const q = { name: n, stay: v.stay === "other" ? "home" : v.stay, guest: true }; people.push(q); byName[n] = q; }
  };
  // people on the trip count once they've landed; guests (people who added themselves) only for plans they said they're
  // going to (the sheet's ins, v15) or a dinner they're hosting
  const hereAt = (date, hm) => people.filter(p => !p.guest && (!p.inDate || at(date, hm) >= at(p.inDate, p.inAt))).map(p => p.name);
  const goingTo = async (x, e) => {
    await withGuests(); const j = await rsvp(), k = e.rk || x.date + "|" + e.label, outs = new Set(((j.out || {})[k]) || []);
    const d = (e.dinner || e.hostable) && (j.dinners || {})[x.date], hosts = d ? String(d.host || "").split(/\s*&\s*/) : [];
    const gs = people.filter(p => p.guest && ((((j.ins || {})[k]) || []).includes(p.name) || hosts.includes(p.name))).map(p => p.name);
    return hereAt(x.date, e.at || "12:00").filter(n => !outs.has(n)).concat(gs);
  };

  if (x) {
    // 1. morning heads-up
    const isLast = x.date === T.days[T.days.length - 1].date, mt = isLast ? MORNING_LAST_DAY : MORNING;
    if (L.hm >= mt && L.hm < "11:00" && !st.sent["am|" + x.date]) {
      await withGuests();
      const plan = await nm(dayPlan(x.ev.filter(e => !e.at || e.at > mt)));
      // who's hosting dinner tonight (the Dinners tab of the sheet, claimed in the app)
      const din = ((await rsvp()).dinners || {})[x.date];
      let dn = "";
      if (din && din.host) {
        const h = listN(String(din.host).split(/\s*&\s*/).filter(Boolean)), t = /^\d\d:\d\d$/.test(din.at) ? " at " + clock(din.at) : "";
        if (x.ev.some(e => e.hostable)) dn = ` ${h} ${/ and /.test(h) ? "are" : "is"} hosting dinner.`;
        else if (din.plan === "out") { const o = (x.dinOpts || []).find(o => o.label === din.what); dn = ` ${o && o.show ? o.show : din.what ? "Dinner at " + din.what : "Dinner out"}${t}, hosted by ${h}.`; }
        else dn = din.what ? ` Dinner at the house${t}: ${din.what}, cooked by ${h}.` : ` Dinner at the house${t}, cooked by ${h}.`;
        dn = await nm(dn);
      }
      if (x.ev.some(e => e.allHands)) dn += " Everyone pitches in for dinner.";
      let wx = "";
      if (x.wx && x.wx.lat) {
        const away = x.wx.n && x.wx.n !== "Westminster" ? `In ${x.wx.n}: ` : "";
        try {   // the National Weather Service first, then NOAA's models through Open-Meteo
          const d = await nwsDay(env, x.wx.lat, x.wx.lon, x.date);
          if (d) wx = ` ${away}${away ? d.sky.charAt(0).toLowerCase() + d.sky.slice(1) : d.sky}, high ${d.hi}°${d.lo != null ? `, low tonight ${d.lo}°` : ""}.${d.snow ? ` ${d.snow} of snow.` : ""}${d.lo != null && d.lo <= 10 ? " Dress warm." : ""}`;
        } catch (e) {}
        if (!wx) try {
          const w = await (await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${x.wx.lat}&longitude=${x.wx.lon}&daily=temperature_2m_max,temperature_2m_min,weather_code&temperature_unit=fahrenheit&timezone=America%2FDenver&forecast_days=1&models=ncep_nbm_conus`)).json();
          const hi = Math.round(w.daily.temperature_2m_max[0]), lo = Math.round(w.daily.temperature_2m_min[0]);
          const sky = skyWord(w.daily.weather_code[0]);
          wx = ` ${away}${away ? sky.toLowerCase() : sky}, high ${hi}°, low ${lo}°.${lo <= 10 ? " Dress warm." : ""}`;
        } catch (e) {}
        try { const a = await wxAlertsNow(env, x.wx.lat, x.wx.lon, now); if (a.length) wx += " " + a.map(a => `${a.event} until ${clock(hhmm(Date.parse(a.ends)))}${local(Date.parse(a.ends)).date !== x.date ? " " + dayName(local(Date.parse(a.ends)).date) : ""}.`).join(" "); } catch (e) {}
      }
      let rd = "";
      if (x.roads) try {
        const R = await roadsReport(env, {}), v = R.ok && R.roads[roadId(x.roads.route)];
        if (v && v.status) rd = ` ${v.name}: ${v.status}.`;
      } catch (e) {}
      // people on the trip, and guests on a day they're going to something (a plan they joined, or a dinner they host)
      await withGuests();
      const jm = await rsvp(), dm = (jm.dinners || {})[x.date], hostsAm = dm ? String(dm.host || "").split(/\s*&\s*/) : [];
      const guestsAm = people.filter(p => p.guest && (hostsAm.includes(p.name) || Object.entries(jm.ins || {}).some(([k, ns]) => k.startsWith(x.date + "|") && (ns || []).includes(p.name)))).map(p => p.name);
      const hereAm = hereAt(x.date, mt).concat(guestsAm);
      msgs.push({ id: "am|" + x.date, pref: "morning", names: hereAm.filter(n => n !== LEADER), title: isLast ? "Merry Christmas" : "Today: " + x.t, body: plan + dn + wx + rd, tag: "am", url: SITE + "#today", ttl: 3 * 3600, urgency: "normal" });
      if (hereAm.includes(LEADER)) {
        let brief = "";
        try { brief = await nm(await leaderBrief({ T, x, mt, people, byName, hereAt, goingTo, rsvp, live, wx, rd })); } catch (err) { brief = plan + dn + wx + rd; }
        msgs.push({ id: "aml|" + x.date, pref: "morning", names: [LEADER], title: (isLast ? "Christmas Day" : x.t) + ": leader brief", body: brief, tag: "am", url: SITE + "#today", ttl: 3 * 3600, urgency: "normal" });
      }
    }

    // 2. time to leave (regular plans and the airport run), only for each person's first plan of the day (Matt, Dec 14);
    // later plans that day get no leave alert. Airport pickups (3) and flight updates (4) are unchanged.
    const leaveOK = e => e.at && !e.who && (/^Leave for/i.test(e.label) || ((e.place || e.dir) && !(e.place && !e.drive)));
    const firstFor = {};
    for (const e of x.ev.filter(leaveOK).sort((a, b) => a.at.localeCompare(b.at))) {
      const ns = /^Leave for/i.test(e.label) ? hereAt(x.date, e.at) : await goingTo(x, e);
      for (const n of ns) if (!(n in firstFor)) firstFor[n] = e;
    }
    const firstOnly = (e, ns) => ns.filter(n => firstFor[n] === e);
    for (const e of x.ev) {
      if (!e.at || e.who) continue;
      const evT = at(x.date, e.at);
      if (/^Leave for/i.test(e.label)) {
        const lt = evT;
        if (now >= lt - 12 * 6e4 && now < lt + 3 * 6e4) {
          await withGuests();
          const left = Math.max(0, Math.round((lt - now) / 6e4));
          const first = firstOnly(e, hereAt(x.date, e.at));
          if (first.length) msgs.push({ id: "lv|" + x.date + "|" + e.label, pref: "leave", names: first, title: e.label, body: left >= 2 ? `Out the door in ${left} min, at ${clock(e.at)}.` : `Time to head out. Safe travels!`, tag: "lv", url: SITE + "#today", ttl: 900, urgency: "high" });
        }
        continue;
      }
      const dest = e.place || e.dir;   // a plan moved to an address someone typed in has no drive time of its own yet
      if (!dest || (e.place && !e.drive)) continue;
      const buf = e.buf || 0;
      const fix = e.leave && e.leave < e.at ? at(x.date, e.leave) : 0;   // a set leave time (v-194): the reminder goes 20 minutes before it
      if (now > evT || now < (fix ? fix - 20 * 6e4 : evT - ((e.place ? e.drive : 90) + buf + 50) * 6e4)) continue;   // only near the time
      const going = firstOnly(e, await goingTo(x, e));
      if (!going.length) continue;
      const groups = {};
      for (const n of going) { const o = e.from === "home" ? ((byName[n] && byName[n].stay) || "home") : e.from; (groups[o] = groups[o] || []).push(n); }
      for (const [o, names] of Object.entries(groups)) {
        const id = "lv|" + x.date + "|" + e.label + "|" + o;
        if (st.sent[id]) continue;
        let mins = e.place ? e.drive : 0, inTraffic = false;
        const g0 = Object.keys(st.geo).length;
        try { mins = Math.max(1, Math.round(await routeMins(T, st, STAY[o] || o, dest))); inTraffic = true; } catch (err) {}
        if (Object.keys(st.geo).length !== g0) dirty = true;
        if (!mins) continue;
        const lt = fix || Math.floor((evT - (mins + buf) * 6e4) / 3e5) * 3e5;
        if (now < lt - (fix ? 20 : 12) * 6e4 || now >= lt + 4 * 6e4) continue;
        const left = Math.round((lt - now) / 6e4);
        const rd = e.place ? await roadNote(env, e.place) : "";
        msgs.push({ id, pref: "leave", names, title: e.label, body: `${left >= 2 ? `Leave by ${clock(hhmm(lt))}` : `Time to leave`} for the ${clock(e.at)} start. About ${dur(mins)}${inTraffic ? " in traffic" : ""} from ${fromName(T, o)}.${rd}`, tag: "lv", url: SITE + "#today", ttl: 900, urgency: "high" });
      }
    }

    // 2b. time to get ready: 90 minutes before leaving for the big outings (off unless someone turns it on).
    // An untimed plan marked readyAt (Estes Park says "Morning") counts as starting then.
    for (const e of x.ev) {
      if (!e.ready || !(e.place || e.dir)) continue;
      const start = e.at || e.readyAt;
      if (!start) continue;
      const evT = at(x.date, start), buf = e.buf || 0;
      if (now > evT || now < evT - ((e.drive || 90) + buf + 90 + 45) * 6e4) continue;   // only near the time
      const going = await goingTo(x, { ...e, at: start });
      const groups = {};
      for (const n of going) { const o = e.from === "home" ? ((byName[n] && byName[n].stay) || "home") : (e.from || "home"); (groups[o] = groups[o] || []).push(n); }
      for (const [o, names] of Object.entries(groups)) {
        const id = "rd|" + x.date + "|" + e.label + "|" + o;
        if (st.sent[id]) continue;
        let mins = e.drive || 0;
        const g0 = Object.keys(st.geo).length;
        try { mins = Math.max(1, Math.round(await routeMins(T, st, STAY[o] || o, e.place || e.dir))); } catch (err) {}
        if (Object.keys(st.geo).length !== g0) dirty = true;
        if (!mins) continue;
        const lt = e.leave && e.leave < start ? at(x.date, e.leave) : Math.floor((evT - (mins + buf) * 6e4) / 3e5) * 3e5, rt = lt - 90 * 6e4;
        if (now < rt - 3 * 6e4 || now >= rt + 6 * 6e4) continue;
        msgs.push({ id, pref: "ready", names, title: "Get ready for " + e.ready, body: `Leave by ${clock(hhmm(lt))} for ${lc(e.label)} at ${clock(start)}.${e.readyNote ? " " + e.readyNote : ""}`, tag: "rd", url: SITE + "#today", ttl: 3600, urgency: "normal" });
      }
    }

    // 3. airport pickups: one trip per driver, leaving when the last of their flights lands (the app's rule)
    const lv = await live();
    const pickups = {};
    for (const e of x.ev.filter(e => e.who && e.at && e.drive)) {
      const f = (T.flights || []).find(f => f.who === e.who && f.inDate === x.date) || {};
      const v = f.inFlight ? (lv.flights || {})[f.inFlight + "@" + x.date] : null;
      const land = v && v.est ? v.est : e.at;
      const k = x.date + "|" + (f.pickup || e.who) + "|" + e.from;
      const pk = pickups[k] = pickups[k] || { land, e, who: [], lands: [], fns: [], f };
      pk.who.push(e.who); pk.lands.push([land, e.who]);
      if (land > pk.land) { pk.land = land; pk.e = e; pk.f = f; }
      if (f.inFlight) pk.fns.push(f.inFlight);
    }
    for (const [k, pk] of Object.entries(pickups)) {
      const lt = at(x.date, pk.land), id = "pk|" + k;
      if (st.sent[id] || now < lt - 12 * 6e4 || now >= lt + 4 * 6e4) continue;
      const names = pickupNames(T, x, pk.f, pk.e).filter(n => hereAt(x.date, pk.land).includes(n));
      const ppl = pk.who.flatMap(w => w.split(" and ")), left = Math.round((lt - now) / 6e4);
      const ls = pk.lands.sort((a, b) => a[0] < b[0] ? -1 : 1), many = new Set(ls.map(l => l[0])).size > 1;
      const who = await nm(many ? ls.map(([t, w], i) => `${w} ${i ? "at" : (/ and /.test(w) ? "land at" : "lands at")} ${clock(t)}`).join(", ") : `${listN(ppl)} land${ppl.length > 1 ? "" : "s"} at ${clock(pk.land)}`);
      msgs.push({ id, pref: "leave", names, title: "Airport pickup", body: `${who}. ${left >= 2 ? `Head to DEN in ${left} min` : "Head to DEN now"}. It's about ${dur(pk.e.drive)} away.`, tag: "pk", url: SITE + "#today", ttl: 1800, urgency: "high" });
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
    const to = subs.filter(s => m.names.includes(s.n) && s.p && (m.pref === "ready" ? s.p.ready === true : s.p[m.pref] !== false));
    for (const s of to) { const code = await sendTo(env, s, m); log.push(`${m.id} -> ${s.n}: ${code}`); }
    if (!to.length) log.push(`${m.id} -> nobody signed up`);
  }
  for (const [k, t] of Object.entries(st.sent)) if (now - t > 3 * 864e5) { delete st.sent[k]; dirty = true; }
  if (dirty) await env.PUSH.put("state", JSON.stringify(st));
  return log;
}

/* ---------- flight status, from AeroDataBox (through RapidAPI) ---------- */
// Each trip flight (flights[] in the app: inFlight/inDate/inAt for arrivals at DEN, outFlight/outDate/outAt
// for departures) is looked up from 3 hours before it until it lands or leaves (or is cancelled), as often as
// the plan allows. RapidAPI reports the allowance left with every answer (the free plan: 400 units a month,
// 2 per lookup), so the Worker shares what's left between the flights still to come and picks the richest
// PACE that fits: from every 5 min, then every minute in the last hour, down to every 30 min, then every 10.
// The answer has live.json's shape: {updated, flights: {"WN2931@2026-12-17": {status, sched, est, note}}}.
const ADB = "https://aerodatabox.p.rapidapi.com/flights/number/";
const FLIGHT_CAP = 900, FLIGHT_RESERVE = 6;
// [minutes apart from 3 hours out to 1 hour out, minutes apart in the last hour, lookups per flight]
const PACE = [[5, 1, 84], [5, 2, 54], [10, 2, 42], [10, 3, 32], [15, 3, 28], [15, 5, 20], [30, 10, 10]];
const paceFor = (saved, legsLeft) => {
  const q = saved.quota || {}, cost = q.cost || 2;
  if (q.left == null) return PACE[4];   // until RapidAPI has told us the allowance
  const each = (q.left - FLIGHT_RESERVE) / cost / Math.max(1, legsLeft) * 0.85;   // 15% spare for delays
  return PACE.find(p => p[2] <= each) || PACE[PACE.length - 1];
};
const flightEvery = (now, t, p) => (now >= t - 60 * 6e4 ? p[1] : p[0]) * 6e4;
// FlightAware AeroAPI (Personal): $0.005 a lookup with $5 free a month, so the Worker keeps itself to
// FA_BUDGET lookups a calendar month (Denver time) and never goes past the free allowance.
const FA = "https://aeroapi.flightaware.com/aeroapi/flights/", FA_BUDGET = 800;
export async function flightsReport(env, now, T) {
  const kv = env.PUSH;
  let saved = { updated: "", flights: {}, seen: {}, used: 0, quota: {} };
  try { saved = { ...saved, ...JSON.parse((kv && await kv.get("flights:live")) || "{}") }; } catch (e) {}
  const pub = () => ({ updated: saved.updated, flights: saved.flights, source: saved.source || "" });
  const fa = !!env.FLIGHTAWARE_KEY;
  if ((!fa && !env.AERODATABOX_KEY) || !kv) return pub();
  if (fa) {   // the allowance is this month's budget less what's been used
    const m = local(now).date.slice(0, 7);
    if (!saved.fa || saved.fa.month !== m) saved.fa = { month: m, used: 0 };
    saved.quota = { left: FA_BUDGET - saved.fa.used, limit: FA_BUDGET, cost: 1 };
  }
  if (!T) { T = await tripData(); if (T) await flightEditsFor(T); }
  if (!T) return pub();
  const legs = {};
  for (const f of T.flights || []) {
    if (f.inFlight && f.inDate && f.inAt) legs[f.inFlight + "@" + f.inDate] = { fn: f.inFlight, date: f.inDate, hm: f.inAt, dir: "in" };
    if (f.outFlight && f.outDate && f.outAt) legs[f.outFlight + "@" + f.outDate] = { fn: f.outFlight, date: f.outDate, hm: f.outAt, dir: "out" };
  }
  const isDone = v => /landed|departed|cancel|divert/i.test((v && v.status) || "");
  const legsLeft = Object.entries(legs).filter(([k, l]) => !isDone(saved.flights[k]) && at(l.date, l.hm) + 3 * 36e5 > now).length;
  const pace = paceFor(saved, legsLeft);
  let changed = false;
  for (const [key, l] of Object.entries(legs)) {
    const v = saved.flights[key] || {}, sched = at(l.date, v.sched || l.hm), est = at(l.date, v.est || v.sched || l.hm);
    const open = !isDone(v) && now >= sched - 3 * 36e5 && now <= Math.max(sched, est) + 3 * 36e5;
    const q = saved.quota || {};
    if (!open || now - (saved.seen[key] || 0) < flightEvery(now, Math.max(sched, est), pace) - 5e3) continue;
    if ((!fa && saved.used >= FLIGHT_CAP) || (q.left != null && q.left - (q.cost || 2) < FLIGHT_RESERVE)) continue;
    saved.seen[key] = now; saved.used++; changed = true;
    if (fa) { saved.fa.used++; saved.quota.left--; }
    try { const got = fa ? await lookUpFA(env, l, false) : await lookUp(env, l, false, saved); if (got) { saved.flights[key] = got; saved.source = fa ? "FlightAware" : "AeroDataBox"; } } catch (e) {}
  }
  if (changed) { saved.updated = new Date(now - 7 * 36e5).toISOString().slice(0, 19) + "-07:00"; await kv.put("flights:live", JSON.stringify(saved)); }
  return pub();
}
// RapidAPI's allowance headers, e.g. x-ratelimit-requests-remaining (or a units one, preferred when present)
function quotaFrom(h) {
  const all = {}; for (const [k, v] of h) if (/ratelimit/i.test(k)) all[k.toLowerCase()] = v;
  const pick = re => { const k = Object.keys(all).find(k => re.test(k)); return k ? +all[k] : null; };
  return { left: pick(/units.*remaining|remaining.*units/) ?? pick(/remaining/), limit: pick(/units.*limit|limit.*units/) ?? pick(/requests-limit|limit$/), headers: all };
}
// one flight on one day: {status, sched, est, note} for its DEN end (arrival for "in", departure for "out")
async function lookUp(env, l, raw, saved) {
  const num = String(l.fn).replace(/^[A-Z]{2}/, "");
  const r = await fetch(`${ADB}WN${num}/${l.date}?dateLocalRole=Both&withAircraftImage=false&withLocation=false`,
    { headers: { "X-RapidAPI-Key": env.AERODATABOX_KEY, "X-RapidAPI-Host": "aerodatabox.p.rapidapi.com", Accept: "application/json" } });
  const q = quotaFrom(r.headers);
  if (saved && q.left != null) {   // learn what a lookup costs from how far the allowance drops
    const p = saved.quota || {};
    if (p.left != null && p.left > q.left && p.left - q.left <= 20) q.cost = Math.max(1, p.left - q.left); else q.cost = p.cost;
    saved.quota = { left: q.left, limit: q.limit, cost: q.cost };
  }
  if (r.status === 204) return raw ? { error: "no flight WN" + num + " that day", quota: q } : null;
  if (!r.ok) { const t = await r.text().catch(() => ""); if (raw) return { error: "AeroDataBox answered " + r.status + " " + t.slice(0, 200), quota: q }; throw new Error("adb " + r.status); }
  const list = (await r.json() || []).filter(f => { const e = l.dir === "in" ? f.arrival : f.departure; return e && e.airport && (e.airport.iata === "DEN" || e.airport.icao === "KDEN"); });
  if (!list.length) return raw ? { error: "WN" + num + " has no " + (l.dir === "in" ? "arrival at" : "departure from") + " DEN that day", quota: q } : null;
  const want = at(l.date, l.hm || "12:00");
  const end = f => l.dir === "in" ? f.arrival : f.departure;
  const f = list.sort((a, b) => Math.abs(tOf(end(a), "scheduled") - want) - Math.abs(tOf(end(b), "scheduled") - want))[0];
  const e = end(f), dep = f.departure || {}, s = String(f.status || "");
  const hm = t => t ? local(t).hm : "";
  // AeroDataBox fills "runway" with a forecast before it happens, so only a runway time already past counts
  const nowT = Date.now(), past = t => t && t <= nowT + 6e4 ? t : 0;
  const rwyE = past(tOf(e, "runway")), rwyD = past(tOf(dep, "runway"));
  const sched = hm(tOf(e, "scheduled"));
  const est = hm(tOf(e, "revised") || tOf(e, "predicted") || rwyE || tOf(e, "scheduled"));
  const late = sched && est ? mins(est) - mins(sched) : 0;
  let status;
  if (/cancel/i.test(s)) status = "Cancelled";
  else if (/divert/i.test(s)) status = "Diverted";
  else if (l.dir === "in" && (/arrived|landed/i.test(s) || (rwyE && /departed|enroute|approaching/i.test(s)))) status = "Landed";
  else if (l.dir === "out" && (/departed|enroute|approaching|arrived|landed/i.test(s) || (rwyD && !/expected|unknown|checkin|boarding|gateclosed/i.test(s)))) status = "Departed";
  else if (late >= 15) status = "Delayed";
  else if (l.dir === "in" && /departed|enroute|approaching/i.test(s)) status = "En route";
  else status = "On time";
  let note = "";
  if (l.dir === "in" && /departed|enroute|approaching/i.test(s)) {
    const city = (dep.airport && (dep.airport.municipalityName || dep.airport.shortName || dep.airport.name)) || "";
    // late leaving the gate: the revised gate time, or takeoff less about 15 minutes of taxiing
    const ds = tOf(dep, "scheduled"), rv = tOf(dep, "revised"), rw = rwyD;
    const dl = ds ? Math.max(rv ? Math.round((rv - ds) / 6e4) : 0, rw ? Math.round((rw - ds) / 6e4) - 15 : 0) : 0;
    if (city) note = dl >= 10 ? `Left ${city} ${dl} min late` : `Left ${city} on time`;
  }
  const out = { status, sched, est, note };
  return raw ? { ...out, quota: q, aerodatabox: { number: f.number, status: f.status, from: dep.airport && dep.airport.iata, to: f.arrival && f.arrival.airport && f.arrival.airport.iata, departure: pickTimes(dep), arrival: pickTimes(f.arrival || {}) } } : out;
}
// one flight on one day from FlightAware: GET /flights/SWA2931?start=..&end=.. (start and end bound its scheduled
// departure). Times come as ISO UTC: scheduled_/estimated_/actual_ + out (gate), off (takeoff), on (landing), in (gate).
async function lookUpFA(env, l, raw) {
  const num = String(l.fn).replace(/^[A-Z]{2}/, ""), want = at(l.date, l.hm || "12:00");
  const iso = t => new Date(t).toISOString().slice(0, 19) + "Z";
  const url = `${FA}SWA${num}?ident_type=designator&start=${iso(want - 14 * 36e5)}&end=${iso(Math.min(want + 6 * 36e5, Date.now() + 47 * 36e5))}`;
  const r = await fetch(url, { headers: { "x-apikey": env.FLIGHTAWARE_KEY, Accept: "application/json" } });
  if (!r.ok) { const t = await r.text().catch(() => ""); if (raw) return { error: "FlightAware answered " + r.status + " " + t.slice(0, 200) }; throw new Error("fa " + r.status); }
  const T = v => v ? Date.parse(v) : 0, hm = t => t ? local(t).hm : "";
  const list = ((await r.json()).flights || []).filter(f => (l.dir === "in" ? f.destination : f.origin) && /^(DEN|KDEN)$/.test((l.dir === "in" ? f.destination : f.origin).code_iata || (l.dir === "in" ? f.destination : f.origin).code || ""));
  if (!list.length) return raw ? { error: "SWA" + num + " has no " + (l.dir === "in" ? "arrival at" : "departure from") + " DEN then" } : null;
  const gate = f => l.dir === "in" ? T(f.scheduled_in || f.scheduled_on) : T(f.scheduled_out || f.scheduled_off);
  const f = list.sort((a, b) => Math.abs(gate(a) - want) - Math.abs(gate(b) - want))[0];
  const nowT = Date.now(), past = v => { const t = T(v); return t && t <= nowT + 6e4 ? t : 0; };
  let status, sched, est;
  if (l.dir === "in") {
    sched = hm(T(f.scheduled_in || f.scheduled_on));
    const landed = past(f.actual_on) || past(f.actual_in);
    est = hm(past(f.actual_in) || T(f.estimated_in) || past(f.actual_on) || T(f.estimated_on) || T(f.scheduled_in));
    status = f.cancelled ? "Cancelled" : f.diverted ? "Diverted" : landed ? "Landed" : null;
    if (!status) { const late = sched && est ? mins(est) - mins(sched) : 0; status = late >= 15 ? "Delayed" : past(f.actual_off) || past(f.actual_out) ? "En route" : "On time"; }
  } else {
    sched = hm(T(f.scheduled_out || f.scheduled_off));
    est = hm(past(f.actual_out) || T(f.estimated_out) || T(f.scheduled_out));
    const late = sched && est ? mins(est) - mins(sched) : 0;
    status = f.cancelled ? "Cancelled" : past(f.actual_out) || past(f.actual_off) ? "Departed" : late >= 15 ? "Delayed" : "On time";
  }
  let note = "";
  if (l.dir === "in" && !f.cancelled && (past(f.actual_off) || past(f.actual_out)) && !(past(f.actual_on) || past(f.actual_in))) {
    const city = (f.origin && f.origin.city) || "", so = T(f.scheduled_out), ao = past(f.actual_out);
    const dl = so && ao ? Math.round((ao - so) / 6e4) : Math.round((f.departure_delay || 0) / 60);
    if (city) note = dl >= 10 ? `Left ${city} ${dl} min late` : `Left ${city} on time`;
  }
  const out = { status, sched, est, note };
  return raw ? { ...out, flightaware: { ident: f.ident, status: f.status, from: f.origin && f.origin.code_iata, to: f.destination && f.destination.code_iata, out: [f.scheduled_out, f.estimated_out, f.actual_out], off: [f.scheduled_off, f.estimated_off, f.actual_off], on: [f.scheduled_on, f.estimated_on, f.actual_on], in: [f.scheduled_in, f.estimated_in, f.actual_in] } } : out;
}
/* ---------- one flight for the app's Edit Flight card (app v-140) ----------
   GET /flight?n=WN372&date=2026-12-17&dir=in -> {ok, fn, status, source, from: {iata, city, time, tz}, to: {iata, city, time, tz}}
   "in" means it lands at DEN that day; "out" means it leaves DEN that day. Times are local to each airport (HH:MM).
   FlightAware answers for flights up to 2 days ahead; past that, AeroDataBox if its key is set, or {ok: false, early: true}.
   Answers are kept 10 minutes in Cloudflare's cache (2 if not found), and FlightAware lookups count against FA_BUDGET. */
const tzAbbr = (t, tz) => { try { return new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "short" }).formatToParts(new Date(t)).find(p => p.type === "timeZoneName").value; } catch (e) { return ""; } };
const hmIn = (t, tz) => { try { return new Intl.DateTimeFormat("en-GB", { timeZone: tz || "America/Denver", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(t)); } catch (e) { return local(t).hm; } };
const statusOf = (dir, o) => {   // o: {cancelled, diverted, landed, departed, airborne, schedEnd, estEnd, now}
  if (o.cancelled) return "Cancelled"; if (o.diverted) return "Diverted";
  if (dir === "in" && o.landed) return "Landed";
  if (dir === "out" && o.departed) return "Departed";
  const late = o.schedEnd && o.estEnd ? Math.round((o.estEnd - o.schedEnd) / 6e4) : 0;
  if (late >= 15) return `Delayed ${late} min`;
  if (dir === "in" && o.airborne) return "En route";
  return o.schedEnd && o.schedEnd - o.now > 864e5 ? "Scheduled" : "On time";
};
export async function flightCard(env, n, date, dir, now) {
  const m = String(n || "").toUpperCase().replace(/SOUTHWEST|\s+/g, "").match(/^(WN)?(\d{1,4})$/);
  if (!m || !/^\d{4}-\d{2}-\d{2}$/.test(date || "")) return { ok: false, error: "use ?n=WN372&date=2026-12-17&dir=in" };
  dir = dir === "out" ? "out" : "in";
  const num = m[2], fn = "WN" + num, key = new Request(`https://flcard.cache/v1/${fn}@${date}@${dir}`);
  try { const c = await caches.default.match(key); if (c) return await c.json(); } catch (e) {}
  const day0 = Date.parse(date + "T00:00:00-07:00"), faOk = !!env.FLIGHTAWARE_KEY && day0 - now < 2 * 864e5 && now - day0 < 10 * 864e5;
  let r = null;
  try {
    if (faOk) r = await cardFA(env, num, fn, date, dir, day0, now);
    if (r && !r.ok && env.AERODATABOX_KEY) r = null;   // FlightAware refused (e.g. 400) or found nothing yet: AeroDataBox instead
    if (r) {}
    else if (env.AERODATABOX_KEY) r = await cardADB(env, num, fn, date, dir, now);
    else if (env.FLIGHTAWARE_KEY) r = { ok: false, fn, early: day0 > now };
    else r = { ok: false, fn, error: "No flight data key is set" };
  } catch (e) { r = { ok: false, fn, error: String(e.message || e) }; }
  try { await caches.default.put(key, new Response(JSON.stringify(r), { headers: { "Cache-Control": "max-age=" + (r.ok ? 600 : 120) } })); } catch (e) {}
  return r;
}
async function cardFA(env, num, fn, date, dir, day0, now) {
  const kv = env.PUSH;   // count it against this month's FlightAware budget
  if (kv) { try { const sv = JSON.parse((await kv.get("flights:live")) || "{}"), mo = local(now).date.slice(0, 7);
    if (!sv.fa || sv.fa.month !== mo) sv.fa = { month: mo, used: 0 };
    if (sv.fa.used >= FA_BUDGET) return { ok: false, fn, error: "This month's flight lookups are used up" };
    sv.fa.used++; await kv.put("flights:live", JSON.stringify(sv)); } catch (e) {} }
  const iso = t => new Date(t).toISOString().slice(0, 19) + "Z";
  // FlightAware takes an end at most 2 days ahead of now (else it answers 400), so the window stops short of that
  const res = await fetch(`${FA}SWA${num}?ident_type=designator&start=${iso(day0 - 14 * 36e5)}&end=${iso(Math.min(day0 + 24 * 36e5, now + 47 * 36e5))}`, { headers: { "x-apikey": env.FLIGHTAWARE_KEY, Accept: "application/json" } });
  if (!res.ok) return { ok: false, fn, error: "FlightAware answered " + res.status };
  const T = v => v ? Date.parse(v) : 0, den = a => a && /^(DEN|KDEN)$/.test(a.code_iata || a.code || "");
  const endT = f => dir === "in" ? T(f.scheduled_in || f.scheduled_on) : T(f.scheduled_out || f.scheduled_off);
  const list = ((await res.json()).flights || []).filter(f => den(dir === "in" ? f.destination : f.origin) && local(endT(f)).date === date);
  if (!list.length) return { ok: false, fn };
  const f = list.sort((a, b) => endT(a) - endT(b))[0], past = v => { const t = T(v); return t && t <= now + 6e4 ? t : 0; };
  const o = f.origin || {}, d = f.destination || {}, depT = T(f.estimated_out || f.scheduled_out), arrT = T(f.estimated_in || f.scheduled_in);
  const schedEnd = dir === "in" ? T(f.scheduled_in) : T(f.scheduled_out), estEnd = dir === "in" ? T(f.estimated_in || f.scheduled_in) : T(f.estimated_out || f.scheduled_out);
  return { ok: true, fn, source: "FlightAware",
    status: statusOf(dir, { cancelled: f.cancelled, diverted: f.diverted, landed: past(f.actual_on) || past(f.actual_in), departed: past(f.actual_out) || past(f.actual_off), airborne: past(f.actual_off) || past(f.actual_out), schedEnd, estEnd, now }),
    from: { iata: o.code_iata || "", city: o.city || "", time: hmIn(depT, o.timezone), tz: tzAbbr(depT, o.timezone) },
    to: { iata: d.code_iata || "", city: d.city || "", time: hmIn(arrT, d.timezone), tz: tzAbbr(arrT, d.timezone) } };
}
async function cardADB(env, num, fn, date, dir, now) {
  const res = await fetch(`${ADB}WN${num}/${date}?dateLocalRole=Both&withAircraftImage=false&withLocation=false`,
    { headers: { "X-RapidAPI-Key": env.AERODATABOX_KEY, "X-RapidAPI-Host": "aerodatabox.p.rapidapi.com", Accept: "application/json" } });
  if (res.status === 204) return { ok: false, fn };
  if (!res.ok) return { ok: false, fn, error: "AeroDataBox answered " + res.status };
  const den = e => e && e.airport && (e.airport.iata === "DEN" || e.airport.icao === "KDEN");
  const list = (await res.json() || []).filter(f => den(dir === "in" ? f.arrival : f.departure));
  if (!list.length) return { ok: false, fn };
  const f = list[0], dp = f.departure || {}, ar = f.arrival || {}, a = dp.airport || {}, b = ar.airport || {};
  const loc = (e, k) => { const v = e[k + "Time"] && e[k + "Time"].local; return v ? String(v).slice(11, 16) : ""; };
  const depT = tOf(dp, "revised") || tOf(dp, "scheduled"), arrT = tOf(ar, "revised") || tOf(ar, "predicted") || tOf(ar, "scheduled");
  const s = String(f.status || ""), schedEnd = dir === "in" ? tOf(ar, "scheduled") : tOf(dp, "scheduled"), estEnd = dir === "in" ? arrT : depT;
  return { ok: true, fn, source: "AeroDataBox",
    status: statusOf(dir, { cancelled: /cancel/i.test(s), diverted: /divert/i.test(s), landed: /arrived|landed/i.test(s), departed: /departed|enroute|approaching|arrived|landed/i.test(s), airborne: /departed|enroute|approaching/i.test(s), schedEnd, estEnd, now }),
    from: { iata: a.iata || "", city: a.municipalityName || a.shortName || "", time: loc(dp, "revised") || loc(dp, "scheduled") || (depT ? hmIn(depT, a.timeZone) : ""), tz: depT ? tzAbbr(depT, a.timeZone) : "" },
    to: { iata: b.iata || "", city: b.municipalityName || b.shortName || "", time: loc(ar, "revised") || loc(ar, "predicted") || loc(ar, "scheduled") || (arrT ? hmIn(arrT, b.timeZone) : ""), tz: arrT ? tzAbbr(arrT, b.timeZone) : "" } };
}
// AeroDataBox times: {scheduledTime: {utc: "2026-12-18 02:30Z", local: ...}} (or the older scheduledTimeUtc)
const tOf = (e, kind) => { if (!e) return 0; const v = (e[kind + "Time"] && e[kind + "Time"].utc) || e[kind + "TimeUtc"]; const t = v ? Date.parse(String(v).replace(" ", "T")) : 0; return isNaN(t) ? 0 : t; };
const pickTimes = e => Object.fromEntries(["scheduled", "revised", "predicted", "runway"].map(k => [k, (e[k + "Time"] && e[k + "Time"].utc) || e[k + "TimeUtc"] || null]));
// GET /flights?test=WN2931&date=2026-11-29&dir=in: look up any Southwest flight once, to check the key works
async function flightTest(env, fn, date, dir) {
  if (env.FLIGHTAWARE_KEY) {   // FlightAware only answers for flights from 10 days back to 2 days ahead
    if (!/^(WN)?\d{1,4}$/i.test(fn || "") || !/^\d{4}-\d{2}-\d{2}$/.test(date || "")) return { ok: false, error: "use ?test=WN2931&date=2026-12-17&dir=in" };
    try { const r = await lookUpFA(env, { fn: "WN" + fn.replace(/^WN/i, ""), date, hm: "12:00", dir: dir === "out" ? "out" : "in" }, true); return { ok: !r.error, source: "FlightAware", flight: "WN" + fn.replace(/^WN/i, ""), date, ...r }; }
    catch (e) { return { ok: false, error: String(e.message || e) }; }
  }
  if (!env.AERODATABOX_KEY) return { ok: false, error: "No flight data key is set (FLIGHTAWARE_KEY or AERODATABOX_KEY)" };
  if (!/^(WN)?\d{1,4}$/i.test(fn || "") || !/^\d{4}-\d{2}-\d{2}$/.test(date || "")) return { ok: false, error: "use ?test=WN2931&date=2026-11-29&dir=in (dir: in = lands at DEN, out = leaves DEN)" };
  try { const r = await lookUp(env, { fn: "WN" + fn.replace(/^WN/i, ""), date, hm: "12:00", dir: dir === "out" ? "out" : "in" }, true); return { ok: !r.error, flight: "WN" + fn.replace(/^WN/i, ""), date, ...r }; }
  catch (e) { return { ok: false, error: String(e.message || e) }; }
}

/* ---------- mountain roads, from COtrip ---------- */
// " Berthoud Pass: icy spots, snow packed spots." for a drive over one of our mountain roads, else ""
async function roadNote(env, place) {
  const id = Object.keys(ROADS).find(k => (ROADS[k].over || []).includes(place));
  if (!id) return "";
  try {
    const R = await roadsReport(env, {}), v = R.ok && R.roads[id];
    return v && v.status ? ` ${ROADS[id].short}: ${v.status.charAt(0).toLowerCase() + v.status.slice(1)}.` : "";
  } catch (e) { return ""; }
}
// Reads COtrip's road-conditions and incidents feeds, keeps what lies on our two stretches, and
// boils each down to a short line for the app ("Snow packed, chain law in effect").
// The answer is cached for 5 minutes, so phones can ask as often as they like.
// Every COtrip feed returns at most 100 records and says nothing about more. Ask for one big page first;
// failing that, step through pages with whichever paging style gives new records. The style that works
// is remembered (all feeds share one API, so one style) for as long as this Worker instance lives.
const PAGE = 100, MAX_PAGES = 15;
const BIG = ["limit", "pageSize", "per_page", "$top", "count", "size"];
const STEP = [["offset", n => n], ["skip", n => n], ["start", n => n], ["startIndex", n => n], ["$skip", n => n], ["page", (n, p) => p], ["pageNumber", (n, p) => p], ["page0", (n, p) => p - 1]];
const PAGING = {};
async function fetchAll(env, name, fetchFn) {
  const base = COTRIP + name + "?apiKey=" + encodeURIComponent(env.COTRIP_KEY);
  const get = async extra => {
    const r = await fetchFn(base + (extra ? "&" + extra : ""), { headers: { Accept: "application/json" } });
    if (!r.ok) return { status: r.status };
    const j = await r.json();
    return { status: r.status, items: Array.isArray(j) ? j : j.features || j.data || [] };
  };
  const idOf = f => { const p = props(f); return String(p.id != null ? p.id : f.id != null ? f.id : JSON.stringify(p).slice(0, 80)); };
  let first;
  try { first = await get(""); } catch (e) { return { status: "error" }; }
  if (!first.items || first.items.length < PAGE) return { ...first, pages: 1, how: "" };
  const seen = new Set(first.items.map(idOf));
  // 1. one big page
  for (const k of PAGING.cotrip ? (PAGING.cotrip.big ? [PAGING.cotrip.big] : []) : BIG) {
    try { const r = await get(`${k.replace("page0", "page")}=2000`); if (r.items && r.items.length > first.items.length) { PAGING.cotrip = { big: k }; return { status: 200, items: r.items, pages: 1, how: k + "=2000" }; } } catch (e) {}
  }
  // 2. step through pages
  for (const [k, val] of STEP) {
    if (PAGING.cotrip && PAGING.cotrip.step && PAGING.cotrip.step !== k) continue;
    const param = k === "page0" ? "page" : k, all = [...first.items];
    let p = 2, fresh = true;
    while (fresh && p <= MAX_PAGES) {
      let r; try { r = await get(`${param}=${val(all.length, p)}`); } catch (e) { break; }
      const add = (r.items || []).filter(f => !seen.has(idOf(f)));
      if (!add.length) { fresh = false; break; }
      add.forEach(f => seen.add(idOf(f))); all.push(...add); p++;
      if ((r.items || []).length < PAGE) break;
    }
    if (all.length > first.items.length) { PAGING.cotrip = { step: k }; return { status: 200, items: all, pages: p - 1, how: param }; }
  }
  return { ...first, pages: 1, how: "none found" };
}

export async function roadsReport(env, { debug = false, fetchFn = fetch, noCache = false } = {}) {
  if (!env.COTRIP_KEY) return { ok: false, error: "COTRIP_KEY secret is not set" };
  const cacheKey = new Request("https://roads.cache/" + ROADS_VERSION + (debug ? "?debug" : ""));   // a new version never serves an old answer
  const cache = !noCache && typeof caches !== "undefined" ? caches.default : null;
  if (cache) { const hit = await cache.match(cacheKey); if (hit) return hit.json(); }
  // COtrip's full download is several MB, so the last answer is also kept in KV for 10 minutes and shared everywhere
  const kv = !noCache && !debug && env.PUSH ? env.PUSH : null;
  if (kv) { try { const old = JSON.parse((await kv.get("roads:" + ROADS_VERSION)) || "null"); if (old && Date.now() - old.updated < 10 * 6e4) return old; } catch (e) {} }

  const feeds = {}, status = {};
  for (const [k, name] of Object.entries(COTRIP_FEEDS)) {
    const got = await fetchAll(env, name, fetchFn);
    status[name] = got.status + (got.items ? ` (${got.items.length} records${got.pages > 1 ? `, ${got.pages} pages by "${got.how}"` : /=/.test(got.how || "") ? `, in one page by "${got.how}"` : got.how === "none found" ? ", only the first 100: no way to get more pages found" : ""})` : "");
    if (got.items) feeds[k] = got.items;
  }
  if (!feeds.conditions && !feeds.alerts) return { ok: false, error: "COtrip feeds unavailable", feeds: status };
  // planned events count only while under way
  const now = Date.now(), t = v => typeof v === "number" ? v : Date.parse(v);
  const active = (feeds.planned || []).filter(f => { const p = props(f), a = t(p.startTime), b = t(p.clearTime || p.endTime); return (!a || a <= now) && (!b || isNaN(b) || b > now); });
  feeds.alerts = [...(feeds.alerts || []), ...active];

  const roads = {};
  for (const [id, R] of Object.entries(ROADS)) {
    const segs = (feeds.conditions || []).filter(f => onStretch(f, R)), alerts = (feeds.alerts || []).filter(f => onRoad(f, R));
    const conds = [...new Set(segs.map(f => condText(props(f))).filter(Boolean))].sort((a, b) => rank(b) - rank(a));
    const heads = [...new Set(alerts.map(f => alertText(props(f))).filter(Boolean))].sort((a, b) => rank(b) - rank(a));
    const times = [...segs, ...alerts].map(f => when(props(f))).filter(Boolean);
    // the worst thing first: a closure or chain law beats the surface condition
    const top = [heads[0], conds[0]].filter(Boolean).sort((a, b) => rank(b) - rank(a));
    const line = top.length ? shorten(top[0] + (top[1] && rank(top[1]) > 0 && !sameIdea(top[0], top[1]) ? ", " + top[1].toLowerCase() : "")) : (segs.length ? "No problems reported" : "");
    roads[id] = { name: R.name, status: line, conditions: conds.slice(0, 4), alerts: heads.slice(0, 3), segments: segs.length, reported: times.length ? Math.max(...times) : null };
    if (debug) roads[id].matched = { conditions: segs.map(brief), alerts: alerts.slice(0, 3).map(props) };
  }
  const res = { ok: true, version: ROADS_VERSION, updated: Date.now(), roads };
  if (debug) {   // what's on offer, to check the matching: every US 40 / US 36 / CO 7 stretch, and a look at the incidents feed
    const near = f => { const r = String(props(f).routeName || props(f).name || ""); return /\b(US|CO)[ -]?(40|36|7)(?!\d)/i.test(r); };
    res.feeds = status;
    res.candidates = (feeds.conditions || []).filter(near).filter(f => /estes|lyons|empire|winter park|berthoud/i.test(String(props(f).name))).map(brief);
    const ours = /berthoud|empire|winter park|fraser|estes|lyons|pinewood|st\.? vrain/i;
    res.alertsNearUs = (feeds.alerts || []).filter(f => ours.test(JSON.stringify(props(f))) || /\bUS[ -]?(40|36)[NSEW]?\b/i.test(String(props(f).routeName))).slice(0, 6).map(f => ({ routeName: props(f).routeName, type: props(f).type, msg: String(props(f).travelerInformationMessage || "").slice(0, 160), short: alertText(props(f)) }));
  }
  if (cache) await cache.put(cacheKey, new Response(JSON.stringify(res), { headers: { "Content-Type": "application/json", "Cache-Control": "max-age=300" } }));
  if (kv) { try { await kv.put("roads:" + ROADS_VERSION, JSON.stringify(res), { expirationTtl: 3600 }); } catch (e) {} }
  return res;
}
const props = f => (f && (f.properties || f.attributes)) || f || {};
function coordsOf(f) {
  const g = f && f.geometry, out = [];
  const walk = c => { if (!Array.isArray(c)) return; if (typeof c[0] === "number") out.push(c); else c.forEach(walk); };
  if (g) walk(g.coordinates);
  const p = props(f);
  for (const [a, b] of [["primaryLatitude", "primaryLongitude"], ["secondaryLatitude", "secondaryLongitude"], ["latitude", "longitude"]])
    if (p[a] != null && p[b] != null) out.push([+p[b], +p[a]]);
  return out;
}
const onHwy = (p, R) => { const route = [p.routeName, p.route, p.roadName, p.highway].find(v => typeof v === "string"); return route ? R.hwy.test(route.trim()) : false; };
// a road-conditions stretch: by its name ("US 40, between Moffat Road (Winter Park) and I-70 (near Empire)")
function onStretch(f, R) { const p = props(f); return onHwy(p, R) && R.stretch.test([p.name, p.nameId].filter(v => typeof v === "string").join(" ")); }
// an incident or planned event: on the highway, and in our box or naming one of our places
function onRoad(f, R) {
  const p = props(f), [s, w, n, e] = R.box;
  if (!onHwy(p, R)) return false;
  const label = [p.name, p.description, p.headline, p.travelerInformationMessage, p.landmark].filter(v => typeof v === "string").join(" ");
  return R.places.test(label) || coordsOf(f).some(([lon, lat]) => lat >= s && lat <= n && lon >= w && lon <= e);
}
const raw = p => (p.currentConditions || []).filter(c => !isForecast(c)).map(c => JSON.stringify(String(c.conditionDescription || "")).replace(/[^\x20-\x7e]/g, ch => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0")));
const brief = f => { const p = props(f); return { id: p.id, routeName: p.routeName, name: p.name, raw: raw(p), ends: [p.primaryLatitude, p.primaryLongitude, p.secondaryLatitude, p.secondaryLongitude].map(v => v == null ? v : Math.round(v * 1000) / 1000), now: condText(p) }; };
// "4s - wet in areas" reads as "Wet in areas"; the forecast entries are left out (the app has its own weather)
// COtrip puts a code in front ("3 - dry", "4s - wet in areas", "11 icy spots"); drop any leading word with a digit in it
const cleanCond = t => String(t || "").replace(/^[\s\u200b-\u200f\ufeff]*\S*\d\S*\s+(\S*[-\u2010-\u2015\u2212:]\s+)?/, "").trim();
const isForecast = c => c && (c.conditionId === 47 || /forecast text/i.test(c.conditionDescription || ""));
function condText(p) {
  const cc = p.currentConditions || p.conditions;
  if (Array.isArray(cc) && cc.length) return [...new Set(cc.filter(c => !isForecast(c)).map(c => cleanCond(typeof c === "string" ? c : c.conditionDescription || c.description || c.name || "")).filter(Boolean))].join(", ");
  for (const k of ["conditionDescription", "roadCondition", "condition", "surfaceCondition", "status", "description"]) if (typeof p[k] === "string" && p[k].trim()) return p[k].trim();
  return "";
}
// COtrip's incident messages run long ("Between X and Y at Mile Point 4. Road maintenance operations. ..."),
// so boil each down: chain or traction law, a closure, or its type and first impact ("Maintenance operations, alternating traffic")
function alertText(p) {
  const imp = Array.isArray(p.additionalImpacts) ? p.additionalImpacts : [];
  const all = [p.travelerInformationMessage, p.headline, p.description, p.type, ...imp].filter(v => typeof v === "string").join(" ");
  if (/chain law/i.test(all)) return /commercial|truck/i.test(all) && !/passenger/i.test(all) ? "Chain law for trucks" : "Chain law in effect";
  if (/traction law/i.test(all)) return "Traction law in effect";
  // a closure only when COtrip says so; "left lane closed", "shoulders closed" and alternating traffic aren't
  if (/\b(road|highway|pass) (is |has been )?closed|full closure|closed in both directions|all lanes (are )?closed/i.test(all) && !/alternating traffic/i.test(all)) return "Closed" + (p.type && !/clos/i.test(p.type) ? " (" + String(p.type).toLowerCase() + ")" : "");
  const bits = [p.type, imp.find(x => !/both directions/i.test(x))].filter(v => typeof v === "string" && v.trim());
  if (bits.length) return bits.map((b, i) => i ? b.toLowerCase() : b).join(", ");
  return typeof p.headline === "string" ? p.headline.trim() : "";
}
function when(p) {
  const cc = (p.currentConditions || []).filter(c => !isForecast(c)).map(c => c.updateTime || c.confirmationTime).filter(v => typeof v === "number");
  if (cc.length) return Math.max(...cc);
  for (const k of ["lastUpdated", "updateTime", "updated", "reportTime", "lastUpdatedTime", "timestamp", "startTime"]) {
    const v = p[k]; if (v == null || v === "") continue;
    const t = typeof v === "number" ? (v < 1e12 ? v * 1000 : v) : Date.parse(v);
    if (t && !isNaN(t)) return t;
  }
  return null;
}
// how much a line matters: closed > chain law > traction law > snow or ice > wet > the rest
const rank = t => /clos/i.test(t) ? 6 : /chain law for trucks/i.test(t) ? 2 : /chain/i.test(t) ? 5 : /traction/i.test(t) ? 4 : /avalanche|ice|icy|snow|packed|slick/i.test(t) ? 3 : /wet|slush|fog|wind/i.test(t) ? 2 : /dry|normal|good/i.test(t) ? 0 : 1;
const sameIdea = (a, b) => rank(a) === rank(b);
// up to about 60 characters, cut between phrases rather than mid-word
const shorten = t => {
  t = String(t).replace(/\s+/g, " ").trim(); t = t.charAt(0).toUpperCase() + t.slice(1);
  if (t.length <= 60) return t;
  let o = ""; for (const part of t.split(/, /)) { const n = o ? o + ", " + part.toLowerCase() : part; if (n.length > 60) break; o = n; }
  return o || t.slice(0, 57).replace(/\s+\S*$/, "") + "…";
};

/* ---------- drive times, from TomTom ---------- */
// GET /drive: minutes from one trip place to another (by the coordinates in the trip data; new TomTom keys can't use
// its old address search, so that's only a fallback), in traffic now, or (with depart) TomTom's usual traffic at that
// hour. Only the trip's own places, so the key can't be used for anything else. Answers are kept a few minutes in memory.
let TRIP = null, TRIP_T = 0;
const tripCached = async () => { if (!TRIP || Date.now() - TRIP_T > 10 * 6e4) { const t = await tripData(); if (t) { TRIP = t; TRIP_T = Date.now(); } } return TRIP; };
const GEO = {}, DRIVE = {};
export async function driveReport(env, a, b, depart, fetchFn = fetch) {
  if (!env.TOMTOM_KEY) return { ok: false, error: "TOMTOM_KEY secret is not set", status: 503 };
  const key = String(env.TOMTOM_KEY).trim().replace(/^["']|["']$/g, "");   // a pasted key sometimes brings a space or quotes
  if (depart && !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[-+]\d\d:\d\d$/.test(depart)) return { ok: false, error: "depart should look like 2026-12-18T10:15:00-07:00", status: 400 };
  const T = await tripCached();
  if (!T) return { ok: false, error: "Couldn't read the trip", status: 502 };
  if (!a || !b || !(T.places[a] || okRef(a)) || !(T.places[b] || okRef(b))) return { ok: false, error: "Unknown place", status: 400 };
  const k = a + "|" + b + "|" + (depart || ""), hit = DRIVE[k];
  if (hit && Date.now() - hit.t < (depart ? 6 * 36e5 : 3 * 6e4)) return { ok: true, mins: hit.mins, cached: true };
  const geo = async pid => {
    if (!T.places[pid]) return locate(pid, key, fetchFn);   // a Maps link or address someone put in the app
    const ll = T.places[pid].ll;
    if (ll) return { lat: ll[0], lon: ll[1] };   // the trip's places carry checked coordinates; TomTom search is only a fallback
    const q = T.places[pid].q;
    if (GEO[q]) return GEO[q];
    if (env.PUSH) try { const v = JSON.parse((await env.PUSH.get("geo:" + q)) || "null"); if (v) return (GEO[q] = v); } catch (e) {}
    const g = await fetchFn(`https://api.tomtom.com/search/2/geocode/${encodeURIComponent(q)}.json?key=${encodeURIComponent(key)}&limit=1&countrySet=US`);
    if (!g.ok) throw new Error(`TomTom search ${g.status}: ${(await g.text()).replace(key, "…").slice(0, 160)}`);   // e.g. a key without the Search API
    const p = ((await g.json()).results || [])[0];
    if (!p) throw new Error("TomTom found no place for " + pid);
    GEO[q] = p.position;
    if (env.PUSH) try { await env.PUSH.put("geo:" + q, JSON.stringify(p.position)); } catch (e) {}   // a place is looked up once, ever
    return p.position;
  };
  try {
    const [A, B] = await Promise.all([geo(a), geo(b)]);
    const r = await fetchFn(`https://api.tomtom.com/routing/1/calculateRoute/${A.lat},${A.lon}:${B.lat},${B.lon}/json?key=${encodeURIComponent(key)}&traffic=true&travelMode=car&routeType=fastest${depart ? "&departAt=" + encodeURIComponent(depart) : ""}`);
    if (!r.ok) return { ok: false, error: `TomTom routing ${r.status}: ${(await r.text()).replace(key, "…").slice(0, 160)}`, status: 502 };
    const mins = (await r.json()).routes[0].summary.travelTimeInSeconds / 60;
    DRIVE[k] = { mins, t: Date.now() };
    return { ok: true, mins };
  } catch (e) { return { ok: false, error: String(e.message || e), status: 502 }; }
}

/* ---------- places people put in the app ---------- */
// A plan, reservation or place to stay changed in the app can point anywhere: a Google or Apple Maps link (short or
// long), or an address the app turned into a Google Maps link. Its coordinates come from the link itself when it has
// them; otherwise its address or place name is looked up (TomTom's search, then OpenStreetMap's Nominatim). Only places
// in Colorado count, so a lookup can't wander. Each one is kept in KV for good.
export const okRef = r => typeof r === "string" && r.length >= 3 && r.length <= 400 && /^https:\/\/\S+$/.test(r);
const IN_CO = p => !!p && p.lat > 36.5 && p.lat < 41.5 && p.lon > -109.5 && p.lon < -101.5;
const dec = v => { try { return decodeURIComponent(v); } catch (e) { return v; } };
// coordinates written into a link: Google's exact place (!3d..!4d..), or a coordinate parameter
export function coordsIn(u) {
  const s = dec(String(u || ""));
  let m = s.match(/!3d(-?\d{1,2}\.\d+)!4d(-?\d{1,3}\.\d+)/);
  if (m) return { lat: +m[1], lon: +m[2] };
  for (const k of ["destination", "daddr", "q", "query", "ll", "sll", "coordinate", "center", "address"]) {
    m = s.match(new RegExp("[?&]" + k + "=(-?\\d{1,2}\\.\\d+),\\s*(-?\\d{1,3}\\.\\d+)"));
    if (m) return { lat: +m[1], lon: +m[2] };
  }
  return null;
}
// where the map was centered when the link was shared (a fallback: usually the place itself)
const centerIn = u => { const m = dec(String(u || "")).match(/@(-?\d{1,2}\.\d+),(-?\d{1,3}\.\d+)/); return m ? { lat: +m[1], lon: +m[2] } : null; };
// the address or place name a link names
export function textIn(u) {
  let url; try { url = new URL(u); } catch (e) { return ""; }
  for (const k of ["destination", "daddr", "q", "query", "address", "name"]) { const v = url.searchParams.get(k); if (v && !/^-?\d+\.\d+,/.test(v)) return v.trim(); }
  const m = url.pathname.match(/\/maps\/(?:place|search)\/([^/]+)/);
  return m ? dec(m[1].replace(/\+/g, " ")).trim() : "";
}
const SHORT = /^https:\/\/(maps\.app\.goo\.gl|goo\.gl|g\.co|maps\.apple\/|maps\.apple\.com\/p\/)/i;
// a short link (maps.app.goo.gl/…, maps.apple/p/…) leads to the full one
async function unshorten(u, fetchFn) {
  for (let i = 0; i < 5 && (SHORT.test(u) || /consent\.google/.test(u)); i++) {
    if (/consent\.google/.test(u)) { const c = new URL(u).searchParams.get("continue"); if (!c) break; u = c; continue; }
    const r = await fetchFn(u, { redirect: "manual", headers: { "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)" } });
    const to = r.headers.get("location");
    if (!to) break;
    u = new URL(to, u).href;
  }
  return u;
}
const NEAR = { lat: 39.74, lon: -105.0 };
async function findText(q, key, fetchFn) {
  const tries = [];
  if (key) {
    const qs = `limit=1&countrySet=US&lat=${NEAR.lat}&lon=${NEAR.lon}&key=${encodeURIComponent(key)}`, pick = j => (j.results || [])[0] && j.results[0].position;
    tries.push(["tomtom", `https://api.tomtom.com/maps/orbis/places/search/${encodeURIComponent(q)}.json?apiVersion=1&${qs}`, {}, pick]);
    tries.push(["tomtom", `https://api.tomtom.com/search/2/search/${encodeURIComponent(q)}.json?${qs}`, {}, pick]);
  }
  tries.push(["openstreetmap", `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&countrycodes=us&viewbox=-106.2,40.6,-104.4,39.3&q=${encodeURIComponent(q)}`,
    { headers: { "User-Agent": "DenverChristmas/1.0 (family trip app; " + SITE + ")" } }, j => j[0] && { lat: +j[0].lat, lon: +j[0].lon }]);
  const why = [];
  for (const [src, url, opt, pick] of tries) {
    try { const r = await fetchFn(url, opt); if (!r.ok) { why.push(src + " " + r.status); continue; } const p = pick(await r.json());
      if (IN_CO(p)) return { lat: p.lat, lon: p.lon, src }; why.push(src + (p ? " found it outside Colorado" : " found nothing"));
    } catch (e) { why.push(src + " failed"); }
  }
  throw new Error("Couldn't find " + q + " (" + why.join(", ") + ")");
}
const LOC = {}, LOCMISS = {};
export async function locate(ref, key, fetchFn = fetch, fresh = false) {
  if (!fresh && LOC[ref]) return LOC[ref];
  if (!fresh && LOCMISS[ref] && Date.now() - LOCMISS[ref] < 10 * 6e4) throw new Error("Couldn't find that place");
  if (!fresh && KV) try { const v = JSON.parse((await KV.get("loc:" + ref)) || "null"); if (v) return (LOC[ref] = v); } catch (e) {}
  try {
    let u = ref, p = coordsIn(u);
    if (!p && SHORT.test(u)) { u = await unshorten(u, fetchFn); p = coordsIn(u); }
    if (p) p = { ...p, src: "link" };
    if (!p || !IN_CO(p)) { const t = textIn(u); if (t) try { p = await findText(t, key, fetchFn); } catch (e) { const c = centerIn(u); if (IN_CO(c)) p = { ...c, src: "map center" }; else throw e; } }
    if (!p) { const c = centerIn(u); if (IN_CO(c)) p = { ...c, src: "map center" }; }
    if (!IN_CO(p)) throw new Error("That link doesn't say where in Colorado it is");
    LOC[ref] = p; delete LOCMISS[ref];
    if (KV) try { await KV.put("loc:" + ref, JSON.stringify(p)); } catch (e) {}
    return p;
  } catch (e) { LOCMISS[ref] = Date.now(); throw e; }
}
// edits to the trip that reach the schedule: a reservation's new address goes to its plan (unless the plan has its own),
// and a place to stay with a new address is routed from there. Returns {stay id: its new address}.
export function tripEdits(T, PL) {
  const STAY = {};
  for (const id in PL || {}) { const o = PL[id]; if (o && !o.del && id.startsWith("st|") && o.dir && !o.place) STAY[id.slice(3)] = o.dir; }
  for (const x of T.days || []) for (const e of x.ev || []) {
    const b = e.booking && PL["bk|" + e.booking], own = PL[e.id];
    if (b && !b.del && "dir" in b && !(own && ("dir" in own || "place" in own))) { if (e.rsvp == null && e.place && e.place !== "den") e.rsvp = true; e.place = b.place || null; e.dir = b.dir || ""; }
  }
  // a plan someone added at an address leaves from the plan before it (as the app shows it)
  for (const x of T.days || []) x.ev.forEach((e, i) => {
    if (e.place || !e.dir || e.from) return;
    const pv = x.ev.slice(0, i).reverse().find(q => (q.place && q.place !== "den") || q.dir);
    e.from = pv ? pv.place || pv.dir : "home";
  });
  return STAY;
}

/* ---------- weather, from the National Weather Service ---------- */
// GET /wx: the NWS forecast for each place on the trip (written by the forecasters at NWS Boulder, the
// same forecast as weather.gov), plus any watch, warning or advisory there. Free, no key; NWS asks
// every app to send a User-Agent saying who it is. It covers about 7 days; the app uses NOAA's models
// through Open-Meteo beyond that. One answer is kept in KV for 10 minutes and shared by every phone.
const NWS = "https://api.weather.gov";
const NWS_UA = "DenverChristmas/1.0 (+" + SITE + ")";
const WX_VERSION = "w1";   // change it whenever this weather code changes, so an old answer isn't served
const WX_FRESH = 10 * 6e4;
const nwsGet = async (path, fetchFn) => {
  for (let i = 0; i < 2; i++) {   // the NWS API now and then answers 500 and works on a second try
    const r = await fetchFn(NWS + path, { headers: { "User-Agent": NWS_UA, Accept: "application/geo+json" } });
    if (r.ok) return r.json();
    if (r.status < 500) throw new Error("NWS " + r.status + " " + path);
  }
  throw new Error("NWS failed " + path);
};
// "Rain And Snow Showers then Mostly Cloudy" reads as "Rain and snow showers, then mostly cloudy"
const wxSentence = s => { s = String(s || "").trim().toLowerCase().replace(/ then /g, ", then "); return s ? s[0].toUpperCase() + s.slice(1) : ""; };
// the picture: the icon address names its weather, e.g. .../day/snow,70/bkn?size=medium
const NWS_SNOW = /^(snow|blizzard|rain_snow|snow_sleet|snow_fzra|sleet|fzra|rain_fzra|rain_sleet)$/, NWS_RAIN = /^(rain|rain_showers|rain_showers_hi|tsra|tsra_sct|tsra_hi)$/;
export const nwsKind = icon => {
  const m = String(icon || "").match(/\/(?:day|night)\/([^?]+)/);
  if (!m) return "therm";
  const toks = m[1].split("/").map(t => t.split(",")[0]);
  if (toks.some(t => NWS_SNOW.test(t))) return "snow";
  if (toks.some(t => NWS_RAIN.test(t))) return "rain";
  const t = toks[0].replace(/^wind_/, "");
  return /^(skc|few|hot)$/.test(t) ? "sun" : t === "sct" ? "part" : /^(bkn|ovc|fog|haze|smoke|dust)$/.test(t) ? "cloud" : "therm";
};
const mph = s => { const n = String(s || "").match(/\d+/g); return n ? Math.max(...n.map(Number)) : 0; };
// "New snow accumulation of 1 to 3 inches possible." becomes "1–3 in"; "Little or no snow accumulation" gives nothing
const WORDN = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };
export const nwsSnow = text => {
  const m = String(text || "").match(/new snow accumulation of ([^.]+?) possible/i);
  if (!m) return "";
  let a = m[1].toLowerCase().replace(/\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b/g, w => WORDN[w]);
  if (/less than (a |one )?half (an |of an )?inch/.test(a)) return "under ½ in";
  if (/less than 1 inch/.test(a)) return "under 1 in";
  let r = a.match(/(\d+) to (\d+) inch/); if (r) return `${r[1]}–${r[2]} in`;
  r = a.match(/around (\d+) inch/); if (r) return `about ${r[1]} in`;
  r = a.match(/(\d+) inch/); return r ? `${r[1]} in` : "";
};
// The forecast comes in 12-hour periods: a day (6 AM to 6 PM) and the night after it. Each date gets
// the day's high, sky, rain or snow chance, wind and snow, and the low of the night that follows (as weather.gov shows it).
export function nwsDays(periods) {
  const days = {};
  for (const p of periods || []) {
    const d = String(p.startTime).slice(0, 10), o = days[d] || (days[d] = {});   // startTime carries Denver's offset, so this is Denver's date
    const pop = (p.probabilityOfPrecipitation && p.probabilityOfPrecipitation.value) || 0;
    if (p.isDaytime) Object.assign(o, { hi: p.temperature, sky: wxSentence(p.shortForecast), kind: nwsKind(p.icon), pop, wind: mph(p.windSpeed), snow: nwsSnow(p.detailedForecast) });
    else Object.assign(o, { lo: p.temperature, nsky: wxSentence(p.shortForecast), npop: pop, nsnow: nwsSnow(p.detailedForecast) });
  }
  for (const o of Object.values(days)) for (const k of ["snow", "nsnow"]) if (!o[k]) delete o[k];
  return days;
}
const zoneOf = u => String(u || "").split("/").pop();
// an alert, cut down to what the app shows
const alertBrief = p => ({ id: p.id, event: p.event, severity: p.severity, headline: p.headline, onset: p.onset || p.effective, ends: p.ends || p.expires, expires: p.expires,
  from: p.senderName, what: String(p.description || "").trim(), todo: String(p.instruction || "").trim(), zones: (p.affectedZones || []).map(zoneOf) });

// one place's NWS forecast for one date, for the morning heads-up: the shared answer if it's under 3 hours old,
// otherwise just that place's forecast (two calls at most, so the 5-minute run stays small)
export async function nwsDay(env, lat, lon, date, fetchFn = fetch) {
  const k = lat + "," + lon;
  let c = null;
  if (env.PUSH) try { c = JSON.parse((await env.PUSH.get("wx:" + WX_VERSION)) || "null"); } catch (e) {}
  if (c && Date.now() - c.updated < 3 * 36e5 && c.points && c.points[k] && c.points[k].days[date] && c.points[k].days[date].hi != null) return c.points[k].days[date];
  let g = c && c.grids && c.grids[k] && c.grids[k].g;
  if (!g) { const p = (await nwsGet("/points/" + k, fetchFn)).properties; g = `${p.gridId}/${p.gridX},${p.gridY}`; }
  const d = nwsDays((await nwsGet(`/gridpoints/${g}/forecast`, fetchFn)).properties.periods)[date];
  return d && d.hi != null ? d : null;
}

// watches, warnings and advisories in effect now for a place, from the shared answer (no extra calls)
export async function wxAlertsNow(env, lat, lon, now) {
  let c = null;
  if (env.PUSH) try { c = JSON.parse((await env.PUSH.get("wx:" + WX_VERSION)) || "null"); } catch (e) {}
  const z = c && c.grids && c.grids[lat + "," + lon] && c.grids[lat + "," + lon].z;
  if (!z || Date.now() - c.updated > 3 * 36e5) return [];
  return (c.alerts || []).filter(a => a.zones.some(q => z.includes(q)) && Date.parse(a.onset) <= now + 12 * 36e5 && Date.parse(a.ends) > now);
}

export async function wxReport(env, { fetchFn = fetch, noCache = false, T = null } = {}) {
  const kv = !noCache && env.PUSH ? env.PUSH : null;
  let old = null;
  if (kv) { try { old = JSON.parse((await kv.get("wx:" + WX_VERSION)) || "null"); } catch (e) {} if (old && Date.now() - old.updated < WX_FRESH) return old; }
  T = T || await tripData();
  if (!T) return old || { ok: false, error: "Couldn't read the trip" };
  const pts = {};
  for (const x of T.days || []) if (x.wx && x.wx.lat) for (const w of [x.wx, x.wx.top]) if (w) pts[w.lat + "," + w.lon] = 1;
  // where each place sits on the NWS grid; kept a week (NWS rarely moves its grid)
  const keep = !!(old && old.grids && Date.now() - (old.gridsAt || 0) < 7 * 864e5), grids = keep ? { ...old.grids } : {};
  const res = { ok: true, version: WX_VERSION, src: "National Weather Service", updated: Date.now(), points: {}, alerts: [], grids, gridsAt: keep ? old.gridsAt : Date.now() };
  const errs = [];
  await Promise.all(Object.keys(pts).map(async k => {
    try {
      if (!grids[k]) { const p = (await nwsGet("/points/" + k, fetchFn)).properties; grids[k] = { g: `${p.gridId}/${p.gridX},${p.gridY}`, z: [zoneOf(p.forecastZone), zoneOf(p.county)].filter(Boolean) }; }
      const f = (await nwsGet(`/gridpoints/${grids[k].g}/forecast`, fetchFn)).properties;
      res.points[k] = { grid: grids[k].g, zones: grids[k].z, issued: f.updateTime || f.generatedAt || null, days: nwsDays(f.periods) };
    } catch (e) { errs.push(k + ": " + e.message); if (old && old.points && old.points[k]) res.points[k] = old.points[k]; }
  }));
  // one call for every watch, warning and advisory in the trip's zones
  const zones = [...new Set(Object.values(grids).flatMap(g => g.z || []))];
  if (zones.length) try {
    const a = await nwsGet("/alerts/active?zone=" + zones.join(","), fetchFn);
    res.alerts = (a.features || []).map(f => alertBrief(f.properties)).filter(a => a.event && !/^Test/i.test(a.event));
  } catch (e) { errs.push("alerts: " + e.message); if (old) res.alerts = old.alerts || []; }
  if (errs.length) res.errors = errs;
  if (!Object.keys(res.points).length) return old || { ok: false, error: "NWS unavailable", errors: errs };
  if (kv) try { await kv.put("wx:" + WX_VERSION, JSON.stringify(res)); } catch (e) {}
  return res;
}

/* ---------- the schedule as edited in the app (the same code the app runs) ---------- */
// THE SCHEDULE AS THE FAMILY EDITS IT. Each day keeps the trip's own plans (base). The sheet's Plans tab can change or
// delete any of them (keyed "date|label" as first written) and add new ones (keyed u + random letters). A plan keeps its
// who's-going key (rk) through edits. The Worker runs this same code, so its reminders follow the edited schedule.
const PLAN_KEYS=["label","at","when","note","place","dir","link","pos","rsvp"];
const planBase=days=>{for(const x of days){if(x.base)continue;const seen={};x.base=x.ev.map(e=>{let id=x.date+"|"+e.label;seen[id]=(seen[id]||0)+1;if(seen[id]>1)id+="#"+seen[id];return {...e,id,rk:e.grp?undefined:x.date+"|"+e.label}})}};
export const mergePlans=(days,PL)=>{planBase(days);const by={};for(const x of days){by[x.date]=x;x.ev=[];x.gone=[]}
 for(const x of days)x.base.forEach((b,i)=>{const o=PL[b.id];if(o&&o.del){x.gone.push(b);return}
  const e={...b,pos:i*10};if(o){for(const k of PLAN_KEYS)if(k in o)e[k]=o[k];e.changed=1}
  ((o&&by[o.date])||x).ev.push(e)});
 for(const id in PL){const o=PL[id];if(!o||!o.u||o.del||!by[o.date])continue;const e={id,u:1,rk:"u:"+id,rsvp:true,pos:9999};for(const k of PLAN_KEYS)if(k in o)e[k]=o[k];by[o.date].ev.push(e)}
 for(const x of days)x.ev.sort((a,b)=>a.pos-b.pos)};

/* ---------- trip data, read from the live app ---------- */
// EDIT FLIGHT (app v-134): a person's flight as the family changed it in the app, kept in the sheet's Plans tab as
// "<date>|#fl-in:<who>" (arriving) or "<date>|#fl-out:<who>" (flying home): {label: "WN1234", at: "20:15", note: pickup}.
// The same rule as the app's applyFlights, so flight updates and pickup reminders follow a changed flight number.
const flSlug = w => String(w).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
export function flightEdits(T, PL) {
  for (const f of T.flights || []) {
    const i = f.inDate && PL[f.inDate + "|#fl-in:" + flSlug(f.who)], o = f.outDate && PL[f.outDate + "|#fl-out:" + flSlug(f.who)];
    if (i && !i.del) { if (i.label) f.inFlight = i.label; if (i.at) f.inAt = i.at; if (i.note) f.pickup = i.note; }
    if (o && !o.del) { if (o.label) f.outFlight = o.label; if (o.at) f.outAt = o.at; }
  }
  return T;
}
// for GET /flights (which has no Plans tab at hand): the flight edits, kept 5 minutes in Cloudflare's cache
async function flightEditsFor(T) {
  const key = new Request("https://fledits.cache/v1");
  let PL = null;
  try { const c = await caches.default.match(key); if (c) PL = await c.json(); } catch (e) {}
  if (!PL) {
    const rs = await fetch(RSVP_URL + "?t=" + Date.now()).then(r => r.json()).catch(() => null);
    if (!rs) return T;
    PL = {}; for (const id in rs.plans || {}) if (id.includes("|#fl-")) PL[id] = rs.plans[id];
    try { await caches.default.put(key, new Response(JSON.stringify(PL), { headers: { "Cache-Control": "max-age=300" } })); } catch (e) {}
  }
  return flightEdits(T, PL);
}
// GET /widget: the schedule as the family edited it, in a small shape for the Home Screen widget.
// {start: when the first plane lands ("2026-12-17T19:19", Denver time), days: [{date, t, ev: [{at, when, label}]}]}. Kept 5 minutes.
export async function widgetReport(fetchFn = fetch, useCache = true) {
  const key = new Request("https://widget.cache/v1");
  if (useCache) try { const c = await caches.default.match(key); if (c) return await c.json(); } catch (e) {}
  const T = await tripData(fetchFn);
  if (!T) return { ok: false, error: "trip data unavailable" };
  const rs = await fetchFn(RSVP_URL + "?t=" + Date.now()).then(r => r.json()).catch(() => null);
  const PL = (rs && rs.plans) || {}, DIN = (rs && rs.dinners) || {};
  for (const x of T.days || []) if (x.hostNight && !x.ev.some(e => e.dinner)) x.ev.push({ label: "Dinner", when: "Evening", dinner: 1 });   // as the app adds them
  try { mergePlans(T.days || [], PL); } catch (e) {}
  for (const x of T.days || []) {   // the dinner's name and time as the app shows them (who hosts, a title set in edit mode)
    for (const e of x.ev || []) {
      if (!e.dinner) continue;
      const d = DIN[x.date], po = PL[e.id] || {}, tl = po.label && !po.del ? po.label : "";
      e.label = tl || (d && d.host ? (d.plan === "out" ? (d.what ? (/^dinner\b/i.test(d.what) ? d.what : "Dinner at " + d.what) : "Dinner out") : "Dinner at the house") : x.dinTitle || "Dinner");
      if (d && /^\d\d:\d\d$/.test(d.at || "")) e.at = d.at;
    }
    const ix = [], tm = []; (x.ev || []).forEach((e, i) => { if (e.at) { ix.push(i); tm.push(e); } });   // the app's timeSort
    tm.sort((a, b) => a.at < b.at ? -1 : a.at > b.at ? 1 : 0); ix.forEach((i, k) => { x.ev[i] = tm[k]; });
  }
  try { flightEdits(T, PL); } catch (e) {}
  let start = "";
  for (const f of T.flights || []) if (f.inDate && f.inAt) { const s = f.inDate + "T" + f.inAt; if (!start || s < start) start = s; }
  const days = (T.days || []).map(x => {
    const d = PL[x.date + "|#day"], t = (d && !d.del && d.label) || x.t;
    return { date: x.date, t, ev: (x.ev || []).map(e => ({ at: e.at || "", when: e.when || "", label: String(e.label || "").slice(0, 60) })) };
  });
  const r = { ok: true, start, days };
  if (useCache) try { await caches.default.put(key, new Response(JSON.stringify(r), { headers: { "Cache-Control": "max-age=300" } })); } catch (e) {}
  return r;
}
async function tripData(fetchFn = fetch) {
  try {
    const html = await (await fetchFn(SITE + "index.html?t=" + Date.now(), { cf: { cacheTtl: 60 } })).text();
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
function fromName(T, o) {
  if (/^https:/.test(o || "")) { const pv = (T.days || []).flatMap(x => x.ev).find(q => q.dir === o); return pv ? pv.label : "the last stop"; }
  return FROMNAME[o] || ((T.places || {})[o] || {}).name || o;
}
async function geocode(T, st, pid) {
  if (!T.places[pid]) return locate(pid, TT_KEY);
  const ll = T.places[pid].ll;
  if (ll) return { lat: ll[0], lon: ll[1] };
  const q = T.places[pid].q;
  if (st.geo[q]) return st.geo[q];
  const p = ((await (await fetch(`https://api.tomtom.com/search/2/geocode/${encodeURIComponent(q)}.json?key=${encodeURIComponent(TT_KEY)}&limit=1&countrySet=US`)).json()).results || [])[0];
  if (!p) throw new Error("geocode");
  return (st.geo[q] = p.position);
}
async function routeMins(T, st, a, b) {
  if (!TT_KEY) throw new Error("TOMTOM_KEY secret is not set");
  const A = await geocode(T, st, a), B = await geocode(T, st, b);
  const r = await fetch(`https://api.tomtom.com/routing/1/calculateRoute/${A.lat},${A.lon}:${B.lat},${B.lon}/json?key=${encodeURIComponent(TT_KEY)}&traffic=true&travelMode=car&routeType=fastest`);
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
// Matt's morning brief as trip leader: who's arriving or leaving and who's fetching them, headcounts for the day's
// plans (and who's sitting out), tonight's dinner, anything still open or unbooked in the next few days, then weather.
async function leaderBrief({ T, x, mt, people, byName, hereAt, goingTo, rsvp, live, wx, rd }) {
  const lines = [], fl = T.flights || [], j = await rsvp(), dins = j.dinners || {}, lv = (await live()).flights || {};
  const short = d => { const y = (T.days || []).find(v => v.date === d); return y ? y.d : d.slice(5); };
  const am = hereAt(x.date, mt), night = hereAt(x.date, "23:59");
  // 1. people
  const arr = fl.filter(f => f.inDate === x.date && f.who), dep = fl.filter(f => f.outDate === x.date && f.who);
  lines.push(night.length > am.length ? `${am.length} here this morning, ${night.length} by tonight.` : `${am.length} here today.`);
  for (const f of arr) {
    const v = f.inFlight && lv[f.inFlight + "@" + x.date], is = / and /.test(f.who) ? "land" : "lands";
    let t = clock(f.inAt);
    if (v && v.status === "Cancelled") t = "(flight cancelled!)";
    else if (v && v.est && v.est !== f.inAt) t = `${clock(v.est)} (${v.status === "Landed" ? "landed" : "was " + clock(f.inAt)})`;
    const ev = x.ev.find(e => e.who === f.who) || {}, pk = String(f.pickup || "");
    const who = /rental/i.test(pk) ? "rental car" : byName[pk] ? pk + " driving" : pk ? pk.toLowerCase() + " picking up" : "";
    lines.push(`${f.who} ${is} ${t}${f.inFlight ? "" : ", no flight number yet"}${who ? " · " + who : ""}.`);
  }
  const byTime = {};
  for (const f of dep) (byTime[f.outAt] = byTime[f.outAt] || []).push(...String(f.who).split(/,\s*|\s+and\s+/));
  for (const [t, names] of Object.entries(byTime).sort()) lines.push(`${listN(names)} ${names.length > 1 ? "fly" : "flies"} out at ${clock(t)}.`);
  // 2. today's plans with headcounts
  for (const e of x.ev) {
    if (e.allHands) { lines.push(`${e.label}${e.at ? " " + clock(e.at) : ""}: ${String(e.allHands).toLowerCase()}.`); continue; }
    if (!(e.place || e.dir) || e.place === "den" || e.who || e.rsvp === false) continue;
    const tm = e.at || e.readyAt || "", here = hereAt(x.date, tm || "12:00"), going = await goingTo(x, { ...e, at: tm || "12:00" });
    const outs = here.filter(n => !going.includes(n)), b = (T.bookings || []).find(b => b.id === e.booking), n = b && parseInt(b.party, 10);
    let s = `${e.label}${tm ? " " + clock(tm) : ""}: ${going.length} going`;
    if (outs.length) s += outs.length <= 3 ? ` (${listN(outs)} out)` : ` (${outs.length} out)`;
    if (n && going.length > n) s += `, but only booked for ${n}`;
    else if (n && going.length < n) s += `, booked for ${n}`;
    const hd = e.hostable && dins[x.date] && dins[x.date].host;
    if (hd) s += `, ${listN(String(hd).split(/\s*&\s*/).filter(Boolean))} hosting`;
    if (b && b.status === "todo") s += ", not booked yet";
    lines.push(s + ".");
  }
  // 3. dinner tonight
  if (x.hostNight) {
    const d = dins[x.date];
    if (!d || !d.host) lines.push("Dinner tonight: nobody has claimed it.");
    else {
      const h = listN(String(d.host).split(/\s*&\s*/).filter(Boolean)), t = /^\d\d:\d\d$/.test(d.at) ? " " + clock(d.at) : "";
      const o = (x.dinOpts || []).find(o => d.plan === "home" ? o.plan === "home" : o.label === d.what);
      const what = o && o.show ? o.show : d.plan === "home" ? "Dinner at the house" + (d.what ? " (" + d.what + ")" : "") : d.what ? "Dinner at " + d.what : "Dinner out";
      lines.push(`${what}${t}, ${h} hosting.`);
    }
  }
  // 4. still open: unclaimed dinners and unbooked plans in the next 3 days
  const soon = (T.days || []).filter(y => y.date > x.date && at(y.date, "12:00") - at(x.date, "12:00") <= 3 * 864e5);
  const open = soon.filter(y => y.hostNight && !(dins[y.date] && dins[y.date].host)).map(y => short(y.date));
  if (open.length) lines.push(`Dinner still open: ${listN(open)}.`);
  const todo = (T.bookings || []).filter(b => b.status === "todo" && b.date >= x.date && at(b.date, "12:00") - at(x.date, "12:00") <= 3 * 864e5 && b.date !== x.date).map(b => `${b.what} (${short(b.date)})`);
  if (todo.length) lines.push(`Not booked: ${listN(todo)}.`);
  // 5. weather and roads
  const w = (wx + rd).trim();
  if (w) lines.push(w);
  return lines.join("\n");
}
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
