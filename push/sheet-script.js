// Christmas RSVPs: the back end for the trip app's "Who's going".
// Paste this whole file into Extensions > Apps Script of the "Christmas RSVPs" sheet, then deploy it as a web app
// (Execute as: Me, Who has access: Anyone). The app reads who's sitting out and writes each person's answer here.
const SHEET = "RSVPs", LOG = "Log", PROF = "Profiles", DIN = "Dinners", IDEA = "Ideas", PLANS = "Plans";

function setup_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(SHEET);
  if (!sh) { sh = ss.getSheets()[0]; sh.setName(SHEET); }
  let lg = ss.getSheetByName(LOG);
  if (!lg) { lg = ss.insertSheet(LOG); lg.appendRow(["Time", "Person", "Plan", "Answer"]); lg.setFrozenRows(1); lg.getRange(1, 1, 1, 4).setFontWeight("bold"); }
  let pr = ss.getSheetByName(PROF);
  if (!pr) { pr = ss.insertSheet(PROF); pr.appendRow(["Person", "Name", "Photo", "Updated", "Stay"]); pr.setFrozenRows(1); pr.getRange(1, 1, 1, 5).setFontWeight("bold"); }
  if (pr.getLastColumn() < 5) pr.getRange(1, 5).setValue("Stay").setFontWeight("bold");
  let dn = ss.getSheetByName(DIN);
  if (!dn) { dn = ss.insertSheet(DIN); dn.appendRow(["Date", "Host", "Plan", "What", "Time", "Updated", "Directions"]); dn.setFrozenRows(1); dn.getRange(1, 1, 1, 7).setFontWeight("bold"); dn.getRange("A:A").setNumberFormat("@"); dn.getRange("E:E").setNumberFormat("@"); }
  else if (dn.getRange(1, 7).getValue() !== "Directions") dn.getRange(1, 7).setValue("Directions").setFontWeight("bold");   // v13 added this column
  let id = ss.getSheetByName(IDEA);
  if (!id) { id = ss.insertSheet(IDEA); id.appendRow(["Id", "By", "Idea", "Note", "Link", "Added", "Directions"]); id.setFrozenRows(1); id.getRange(1, 1, 1, 7).setFontWeight("bold"); id.getRange("A:A").setNumberFormat("@"); }
  else if (id.getRange(1, 7).getValue() !== "Directions") id.getRange(1, 7).setValue("Directions").setFontWeight("bold");   // v11 added this column
  let pl = ss.getSheetByName(PLANS);   // v13: schedule changes made in the app
  if (!pl) { pl = ss.insertSheet(PLANS); pl.appendRow(["Id", "Change", "Updated", "By"]); pl.setFrozenRows(1); pl.getRange(1, 1, 1, 4).setFontWeight("bold"); pl.getRange("A:B").setNumberFormat("@"); }
  return { sh, lg, pr, dn, id, pl };
}

// v13: the schedule as the family edits it in the app. One row per plan that's been changed, deleted or added; a
// trip plan's id is its date and name as first written ("2026-12-21|Coors Brewery tour"), an added plan's is u + letters.
// Taking a row away puts a trip plan back the way it was written (or removes a plan someone added).
function readPlans_(pl) {
  const v = pl.getDataRange().getValues(), o = {};
  for (let r = 1; r < v.length; r++) if (v[r][0]) try { o[String(v[r][0])] = JSON.parse(String(v[r][1])); } catch (e) {}
  return o;
}
function savePlan_(pl, person, d) {
  const id = String(d.id || "");
  if (!/^(2026-12-\d\d\|.{1,90}|u[a-z0-9]{6,16}|(bk|st)\|[a-z0-9]{1,20})$/.test(id)) return "";
  const kept = /^(bk|st)\|/.test(id);   // v14: a reservation (bk|) or a place to stay (st|), changed or added in the app
  const v = pl.getDataRange().getValues();
  let row = 0;
  for (let r = 1; r < v.length; r++) if (String(v[r][0]) === id) { row = r + 1; break; }
  if (d.clear) { if (row) pl.deleteRow(row); return "Restored or removed"; }
  const s = d.data || {}, o = {};
  const str = (k, n) => { if (k in s) o[k] = String(s[k] == null ? "" : s[k]).replace(/\s+/g, " ").trim().slice(0, n); };
  str("label", 60); str("note", kept ? 300 : 140); str("when", 20); str("dir", 400); str("link", 400);
  if (kept) { str("what", 60); str("party", 60); str("ref", 40); str("who", 80); }
  if ("status" in s) o.status = ["booked", "todo", "gate"].indexOf(String(s.status)) >= 0 ? String(s.status) : "booked";
  if (kept && s.k) o.k = 1;
  if ("at" in s) o.at = /^([01]\d|2[0-3]):[0-5]\d$/.test(String(s.at)) ? String(s.at) : "";
  if ("date" in s && /^2026-12-\d\d$/.test(String(s.date))) o.date = String(s.date);
  if ("place" in s) o.place = s.place ? String(s.place).slice(0, 30) : null;
  if ("pos" in s && isFinite(+s.pos)) o.pos = +s.pos;
  if (s.rsvp != null) o.rsvp = !!s.rsvp;
  if (s.del) o.del = 1;
  if (s.u) o.u = 1;
  if (o.dir && !/^https:\/\/\S+$/.test(o.dir)) o.dir = "";
  if (o.link && !/^https:\/\/\S+$/.test(o.link)) o.link = "";
  if (o.u && (!o.label || !o.date)) return "";
  if (o.k && !(o.what || o.label)) return "";
  const vals = [id, JSON.stringify(o), new Date(), person];
  if (row) pl.getRange(row, 1, 1, 4).setValues([vals]); else pl.appendRow(vals);
  return (o.del ? "Deleted: " : row ? "Changed: " : o.u || o.k ? "Added: " : "Changed: ") + (o.label || o.what || id.split("|")[1] || id);
}

// Ideas people add under "More to do": anyone can add one, and the person who added it can edit or remove it.
function readIdeas_(id) {
  const v = id.getDataRange().getValues(), o = [];
  for (let r = 1; r < v.length; r++) if (v[r][0] && v[r][2]) o.push({ id: String(v[r][0]), by: String(v[r][1]), title: String(v[r][2]), note: String(v[r][3] || ""), link: String(v[r][4] || ""), dir: String(v[r][6] || "") });
  return o;
}
function saveIdea_(id, person, d) {
  if (d.remove) {
    const v = id.getDataRange().getValues();
    for (let r = v.length - 1; r >= 1; r--) if (String(v[r][0]) === String(d.remove) && String(v[r][1]) === person) id.deleteRow(r + 1);
    return;
  }
  const title = String(d.title || "").replace(/\s+/g, " ").trim().slice(0, 60), note = String(d.note || "").replace(/\s+/g, " ").trim().slice(0, 140);
  let link = String(d.link || "").trim().slice(0, 400);
  if (link && !/^https:\/\/[^\s]+$/.test(link)) link = "";
  let dir = String(d.dir || "").trim().slice(0, 400);   // a directions link (Apple or Google Maps)
  if (dir && !/^https:\/\/[^\s]+$/.test(dir)) dir = "";
  if (!title) return;
  if (d.edit) {   // v12: change your own idea in place, keeping its id, its spot in the list and when it was added
    const v = id.getDataRange().getValues();
    for (let r = 1; r < v.length; r++) if (String(v[r][0]) === String(d.edit) && String(v[r][1]) === person) {
      id.getRange(r + 1, 3, 1, 3).setValues([[title, note, link]]);
      id.getRange(r + 1, 7).setValue(dir);
    }
    return;
  }
  id.appendRow([Utilities.getUuid().slice(0, 8), person, title, note, link, new Date(), dir]);
}

// Display names and photos (small JPEGs, stored as text) that people set in the app.
// People who added themselves in the app also have a Stay (home, airbnb, hotel or other).
const STAYS = ["home", "airbnb", "hotel", "other"];
function readProf_(pr) {
  const v = pr.getDataRange().getValues(), o = {};
  for (let r = 1; r < v.length; r++) if (v[r][0]) {
    o[v[r][0]] = { name: String(v[r][1] || ""), photo: String(v[r][2] || "") };
    if (v[r][4]) o[v[r][0]].stay = String(v[r][4]);
  }
  return o;
}
function saveProf_(pr, person, p, stay) {
  const v = pr.getDataRange().getValues();
  let r = -1;
  for (let i = 1; i < v.length; i++) if (v[i][0] === person) { r = i; break; }
  const old = r >= 0 ? v[r] : [];
  const name = p ? String(p.name || "").slice(0, 20) : String(old[1] || "");
  let photo = p ? String(p.photo || "") : String(old[2] || "");
  if (photo && (!/^data:image\/jpeg;base64,[A-Za-z0-9+\/=]+$/.test(photo) || photo.length > 45000)) photo = "";   // only a plain JPEG, nothing else
  const row = [person, name, photo, new Date(), stay || String(old[4] || "")];
  if (r < 0) pr.appendRow(row); else pr.getRange(r + 1, 1, 1, 5).setValues([row]);
}
// Matt can take someone who added themselves back out: their profile is marked "gone" (so their phone can't
// quietly re-add them), their old stay is kept in column F so he can add them back, any dinner they claimed
// opens back up, and their column comes out of the RSVPs tab.
function removeGuest_(sh, pr, dn, name) {
  const v = pr.getDataRange().getValues();
  if (!pr.getRange(1, 6).getValue()) pr.getRange(1, 6).setValue("Was").setFontWeight("bold");
  for (let i = 1; i < v.length; i++) if (v[i][0] === name && v[i][4] && v[i][4] !== "gone") pr.getRange(i + 1, 5, 1, 2).setValues([["gone", v[i][4]]]);
  const d = dn.getDataRange().getValues();
  for (let i = d.length - 1; i >= 1; i--) if (String(d[i][1]) === name) dn.deleteRow(i + 1);
  if (!sh.getLastColumn()) return;
  const head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0], c = head.indexOf(name);
  if (c < 3 || c >= head.length - 1) return;
  sh.deleteColumn(c + 1);
  const h2 = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0], last = sh.getLastRow();
  if (last > 1) {
    const a = sh.getRange(1, 4).getA1Notation().replace(/\d+/, ""), b = sh.getRange(1, h2.length - 1).getA1Notation().replace(/\d+/, "");
    sh.getRange(2, h2.length, last - 1, 1).setFormulas(Array.from({ length: last - 1 }, (_, i) => ['=COUNTIF(' + a + (i + 2) + ':' + b + (i + 2) + ',"✓")']));
  }
}
// Undo: put a removed guest back with the stay they had. Their RSVPs column comes back (everyone going).
function restoreGuest_(pr, name) {
  const v = pr.getDataRange().getValues();
  for (let i = 1; i < v.length; i++) if (v[i][0] === name && v[i][4] === "gone") {
    const was = STAYS.indexOf(String(v[i][5] || "")) >= 0 ? String(v[i][5]) : "home";
    pr.getRange(i + 1, 4, 1, 3).setValues([[new Date(), was, ""]]);
  }
}
function validPerson_(n) { return typeof n === "string" && /^[A-Za-z][A-Za-z .'-]{0,19}$/.test(n.trim()) && n === n.trim(); }

// One row per plan, one column per person. Everyone starts as ✓ (going), or "Not here yet" before they land.
// v15: guests (people who added themselves; they have a Stay in Profiles) start blank and get ✓ only for plans they join
// v16: a guest's "Not going" is kept as Out, so the app can list it in that plan's window (it never shows on the week view)
function guests_(prof) { const g = {}; for (const n in prof) if (prof[n].stay && prof[n].stay !== "gone") g[n] = 1; return g; }
function ensure_(sh, people, plans, gone, guests) {
  guests = guests || {};
  if (sh.getLastRow() === 0) {
    if (!people.length) return [];
    sh.appendRow(["Key", "Day", "Plan"].concat(people, ["Going"]));
    sh.setFrozenRows(1); sh.setFrozenColumns(3); sh.hideColumns(1);
    sh.getRange(1, 1, 1, people.length + 4).setFontWeight("bold");
    const rng = sh.getRange(2, 4, 500, people.length);
    rng.setHorizontalAlignment("center");
    sh.setConditionalFormatRules([
      SpreadsheetApp.newConditionalFormatRule().whenTextEqualTo("Out").setBackground("#fce8e6").setFontColor("#c5221f").setRanges([rng]).build(),
      SpreadsheetApp.newConditionalFormatRule().whenTextEqualTo("✓").setFontColor("#188038").setRanges([rng]).build(),
      SpreadsheetApp.newConditionalFormatRule().whenTextEqualTo("Not here yet").setFontColor("#9aa0a6").setRanges([rng]).build()
    ]);
  }
  let head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  const missing = (people || []).filter(n => head.slice(3, -1).indexOf(n) < 0 && validPerson_(n) && !(gone || {})[n]).slice(0, 30 - (head.length - 4));
  if (missing.length) {                     // someone added themselves: a column before "Going", counted in everywhere
    missing.forEach(n => {
      const col = head.length;              // the Going column (1-based)
      sh.insertColumnBefore(col);
      sh.getRange(1, col).setValue(n).setFontWeight("bold");
      if (sh.getLastRow() > 1) sh.getRange(2, col, sh.getLastRow() - 1, 1).setValues(Array(sh.getLastRow() - 1).fill([guests[n] ? "" : "✓"])).setHorizontalAlignment("center");
      head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
    });
    const n = head.length - 4, last = sh.getLastRow();
    if (last > 1) {
      const a = sh.getRange(1, 4).getA1Notation().replace(/\d+/, ""), b = sh.getRange(1, head.length - 1).getA1Notation().replace(/\d+/, "");
      sh.getRange(2, head.length, last - 1, 1).setFormulas(Array.from({ length: last - 1 }, (_, i) => ['=COUNTIF(' + a + (i + 2) + ':' + b + (i + 2) + ',"✓")']));
    }
    const rng = sh.getRange(2, 4, 500, n);
    sh.setConditionalFormatRules([
      SpreadsheetApp.newConditionalFormatRule().whenTextEqualTo("Out").setBackground("#fce8e6").setFontColor("#c5221f").setRanges([rng]).build(),
      SpreadsheetApp.newConditionalFormatRule().whenTextEqualTo("✓").setFontColor("#188038").setRanges([rng]).build(),
      SpreadsheetApp.newConditionalFormatRule().whenTextEqualTo("Not here yet").setFontColor("#9aa0a6").setRanges([rng]).build()
    ]);
  }
  const keys = sh.getLastRow() > 1 ? sh.getRange(2, 1, sh.getLastRow() - 1, 1).getValues().map(r => r[0]) : [];
  if (plans && plans.length && sh.getLastRow() > 1) {
    const want = plans.map(p => p.key), v = sh.getRange(2, 1, sh.getLastRow() - 1, head.length).getValues();
    for (let i = v.length - 1; i >= 0; i--)
      if (want.indexOf(v[i][0]) < 0 && v[i].slice(3, -1).every(x => String(x).toLowerCase() !== "out")) { sh.deleteRow(i + 2); keys.splice(i, 1); }
  }
  if (plans && plans.length && sh.getLastRow() > 1) {   // a plan renamed or moved in the app keeps its row; update its day and name
    const v = sh.getRange(2, 1, sh.getLastRow() - 1, 3).getDisplayValues();
    plans.forEach(p => { const i = keys.indexOf(p.key); if (i >= 0 && (v[i][1] !== p.day || v[i][2] !== p.label)) sh.getRange(i + 2, 2, 1, 2).setValues([[p.day, p.label]]); });
  }
  (plans || []).forEach(p => {
    if (keys.indexOf(p.key) >= 0) return;
    const r = sh.getLastRow() + 1;
    const row = [p.key, p.day, p.label].concat(head.slice(3, -1).map(n => guests[n] ? "" : (p.away || []).indexOf(n) >= 0 ? "Not here yet" : "✓"));
    sh.getRange(r, 1, 1, 3).setNumberFormat("@");
    sh.getRange(r, 1, 1, row.length).setValues([row]);
    const a = sh.getRange(r, 4).getA1Notation(), b = sh.getRange(r, head.length - 1).getA1Notation();
    sh.getRange(r, head.length).setFormula('=COUNTIF(' + a + ':' + b + ',"✓")').setHorizontalAlignment("center").setFontWeight("bold");
    keys.push(p.key);
  });
  return head;
}

// out: who's sitting out each plan (people on the trip); ins: which guests are going (v15); nos: which guests said they're not going (v16)
function read_(sh, guests) {
  guests = guests || {};
  if (sh.getLastRow() < 2) return { out: {}, ins: {}, nos: {} };
  const v = sh.getDataRange().getValues(), head = v[0], out = {}, ins = {}, nos = {};
  for (let r = 1; r < v.length; r++)
    for (let c = 3; c < head.length - 1; c++) {
      const val = String(v[r][c]).trim();
      if (guests[head[c]]) { if (val === "✓") (ins[v[r][0]] = ins[v[r][0]] || []).push(head[c]); else if (val.toLowerCase() === "out") (nos[v[r][0]] = nos[v[r][0]] || []).push(head[c]); }
      else if (val.toLowerCase() === "out") (out[v[r][0]] = out[v[r][0]] || []).push(head[c]);
    }
  return { out: out, ins: ins, nos: nos };
}

// Dinner rotation: one row per claimed night. Plan is "home" (cooking at the house) or "out".
// Sheets can turn "2026-12-18" and "18:00" into a date and a time on its own, so reading accepts either form and
// writing marks those cells as plain text first.
function dinKey_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone(), "yyyy-MM-dd");
  return String(v || "").trim();
}
function dinTime_(raw, shown) {
  if (typeof raw === "string" && /^\d\d:\d\d$/.test(raw)) return raw;
  const m = String(shown || "").match(/(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)?/i);
  if (!m) return "";
  let h = +m[1]; const ap = (m[3] || "").toUpperCase();
  if (ap === "PM" && h < 12) h += 12; if (ap === "AM" && h === 12) h = 0;
  return String(h).padStart(2, "0") + ":" + m[2];
}
function readDin_(dn) {
  const rg = dn.getDataRange(), v = rg.getValues(), w = rg.getDisplayValues(), o = {};
  for (let r = 1; r < v.length; r++) {
    const date = dinKey_(v[r][0]);
    if (/^2026-12-\d\d$/.test(date) && v[r][1]) o[date] = { host: String(v[r][1]), plan: String(v[r][2] || "home"), what: String(v[r][3] || ""), at: dinTime_(v[r][4], w[r][4]), dir: String(v[r][6] || "") };
  }
  return o;
}
function saveDin_(dn, d) {
  const date = String(d.date || "");
  if (!/^2026-12-\d\d$/.test(date)) return;
  const v = dn.getDataRange().getValues();
  for (let i = v.length - 1; i >= 1; i--) if (dinKey_(v[i][0]) === date) dn.deleteRow(i + 1);   // one row per night
  if (d.clear) return;
  const host = String(d.host || "").slice(0, 60), plan = d.plan === "out" ? "out" : "home";
  const what = String(d.what || "").slice(0, 40), at = /^\d\d:\d\d$/.test(d.at || "") ? d.at : "";
  if (!/^[A-Za-z][A-Za-z .,'&-]*$/.test(host)) return;
  let dir = String(d.dir || "").trim().slice(0, 400);   // the host's directions (an address turned Maps link, or a pasted one)
  if (dir && !/^https:\/\/\S+$/.test(dir)) dir = "";
  const r = dn.getLastRow() + 1, cells = dn.getRange(r, 1, 1, 7);
  cells.setNumberFormat("@");
  cells.setValues([[date, host, plan, what, at, new Date().toISOString(), dir]]);
}

function json_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }

// A fingerprint of everyone's photos. Phones send back the one they have, and when nothing has changed the
// photos are left out of the answer, so checking every few seconds costs almost no data.
function photoSig_(prof) {
  const s = Object.keys(prof).sort().map(n => n + "|" + (prof[n].photo || "")).join("\n");
  return Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, s, Utilities.Charset.UTF_8)).slice(0, 16);
}
function profOut_(prof, ph) {
  const sig = photoSig_(prof);
  if (ph !== sig) return { profiles: prof, psig: sig };
  const lite = {};
  for (const n in prof) { lite[n] = Object.assign({}, prof[n]); delete lite[n].photo; }
  return { profiles: lite, psig: sig, psame: true };
}

function doGet(e) {
  const { sh, pr, dn, id, pl } = setup_();
  const ph = e && e.parameter ? String(e.parameter.ph || "") : "";
  const prof = readProf_(pr), rs = read_(sh, guests_(prof));
  return json_(Object.assign({ v: 16, out: rs.out, ins: rs.ins, nos: rs.nos, dinners: readDin_(dn), ideas: readIdeas_(id), plans: readPlans_(pl), updated: new Date().toISOString() }, profOut_(prof, ph)));
}

function doPost(e) {
  const b = JSON.parse(e.postData.contents);
  const lock = LockService.getScriptLock(); lock.waitLock(15000);
  try {
    const { sh, lg, pr, dn, id, pl } = setup_();
    if (b.plan && validPerson_(b.person)) {
      const said = savePlan_(pl, b.person, b.plan);
      if (said) lg.appendRow([new Date(), b.person, "Schedule", said]);
    }
    if (b.idea && validPerson_(b.person)) {
      saveIdea_(id, b.person, b.idea);
      lg.appendRow([new Date(), b.person, "Idea", b.idea.remove ? "Removed an idea" : (b.idea.edit ? "Edited: " : "Added: ") + String(b.idea.title || "").slice(0, 60)]);
    }
    if (b.dinner && validPerson_(b.person)) {
      saveDin_(dn, b.dinner);
      lg.appendRow([new Date(), b.person, "Dinner · " + String(b.dinner.date || ""), b.dinner.clear ? "Stopped hosting" : "Host: " + String(b.dinner.host || "").slice(0, 60)]);
    }
    let prof = readProf_(pr);
    if (b.removeGuest && b.person === "Matt" && validPerson_(b.removeGuest) && prof[b.removeGuest] && prof[b.removeGuest].stay) {
      removeGuest_(sh, pr, dn, b.removeGuest); lg.appendRow([new Date(), b.person, "Guest", "Removed " + b.removeGuest]); prof = readProf_(pr);
    }
    if (b.restoreGuest && b.person === "Matt" && prof[b.restoreGuest] && prof[b.restoreGuest].stay === "gone") {
      restoreGuest_(pr, b.restoreGuest); lg.appendRow([new Date(), b.person, "Guest", "Added back " + b.restoreGuest]); prof = readProf_(pr);
    }
    const gone = {}; for (const n in prof) if (prof[n].stay === "gone") gone[n] = 1;
    if (b.join && validPerson_(b.person) && STAYS.indexOf(b.join.stay) >= 0 && !gone[b.person]) { saveProf_(pr, b.person, null, b.join.stay); prof = readProf_(pr); }
    if (b.profile && (b.people || []).indexOf(b.person) >= 0 && !gone[b.person]) saveProf_(pr, b.person, b.profile);
    const head = ensure_(sh, b.people || [], b.plans || [], gone, guests_(prof));
    const c = head.indexOf(b.person);
    const keys = sh.getLastRow() ? sh.getRange(1, 1, sh.getLastRow(), 1).getValues().map(r => r[0]) : [];
    const r = keys.indexOf(b.key);
    if (c >= 3 && c < head.length - 1 && r >= 1 && (b.status === "out" || b.status === "in")) {
      const g = !!guests_(prof)[b.person], cell = sh.getRange(r + 1, c + 1), val = b.status === "out" ? "Out" : "✓";
      if (cell.getValue() !== val && cell.getValue() !== "Not here yet") {
        cell.setValue(val);
        lg.appendRow([new Date(), b.person, sh.getRange(r + 1, 2).getDisplayValue() + " · " + sh.getRange(r + 1, 3).getDisplayValue(), b.status === "out" ? (g ? "Not going" : "Sitting out") : "Going"]);
      }
    }
    const pf = readProf_(pr), rs = read_(sh, guests_(pf));
    return json_(Object.assign({ v: 16, out: rs.out, ins: rs.ins, nos: rs.nos, dinners: readDin_(dn), ideas: readIdeas_(id), plans: readPlans_(pl), updated: new Date().toISOString() }, profOut_(pf, "")));
  } finally { lock.releaseLock(); }
}
