'use strict';

/* =========================================================
   agent.js – סוכן AI בתוך האפליקציה.
   כותבים או מקליטים, והסוכן מבצע: עבודות, לקוחות, יומן, קניות, תשלומים,
   טיימרים, שעות, תזרים וחשבונות. פועל מול Claude (מפתח אישי בהגדרות הסוכן).
   בלי מפתח / בלי קליטה – מבין פקודות בסיסיות (התחלתי, סיימתי…) לבד.
   ========================================================= */

const AG = { msgs: [], ui: [], busy: false, journal: [], cur: null, rec: null };

// ---------- יומן שינויים (לביטול) ----------
async function aSave(store, obj) {
  const before = S[store].find(x => x.id === obj.id);
  AG.cur.push({ store, id: obj.id, before: before ? structuredClone(before) : null });
  return save(store, obj);
}
async function aRemove(store, id) {
  const before = S[store].find(x => x.id === id);
  if (!before) return;
  AG.cur.push({ store, id, before: structuredClone(before) });
  return remove(store, id);
}
async function agUndo() {
  const last = AG.journal.pop();
  if (!last || !last.length) return { ok: false, error: 'אין מה לבטל' };
  for (const e of [...last].reverse()) {
    if (e.before) await save(e.store, e.before); else await remove(e.store, e.id);
  }
  return { ok: true, undone: last.length };
}

// ---------- עזרים ----------
const hhmm = t => { const m = /^(\d{1,2})[:.](\d{2})$/.exec(String(t || '').trim()); return m && +m[1] < 24 && +m[2] < 60 ? `${pad(+m[1])}:${m[2]}` : ''; };
const atToMs = (at, date = today()) => { const h = hhmm(at); if (!h) return Date.now(); const d = parseYmd(date); d.setHours(+h.slice(0, 2), +h.slice(3), 0, 0); return d.getTime(); };
const okDate = d => (/^\d{4}-\d{2}-\d{2}$/.test(d || '') ? d : today());
const strip = o => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && !v.length)));

function resolveClient(a) {
  if (a.client_id) { const c = clientById(a.client_id); if (c) return { client: c }; }
  const det = detectClient(a.client_name, a.phone);
  if (det.client) return { client: det.client };
  const q = normName(a.client_name);
  if (q) {
    const part = S.clients.filter(c => normName(c.name).includes(q) || (normName(c.name).length > 2 && q.includes(normName(c.name))));
    if (part.length === 1) return { client: part[0] };
    if (part.length > 1) return { ambiguous: part.slice(0, 6).map(c => ({ client_id: c.id, name: c.name, phone: c.phone, address: c.address })) };
  }
  return {};
}
const clientBrief = c => { const s = clientStats(c.id); return strip({ client_id: c.id, name: c.name, phone: c.phone, address: c.address, nationality: c.nationality, origin: c.origin, referred_by: c.referredBy, notes: c.notes, jobs: s.count, closed_jobs: s.closed, revenue: s.revenue, open_debt: s.due, last_job: s.last, type: s.closed ? 'לקוח חוזר' : s.count ? 'קיים (טרם נסגרה עבודה)' : 'חדש' }); };
const jobBrief = j => { const c = clientById(j.clientId); return strip({ job_id: j.id, date: j.date, client: c && c.name, client_id: j.clientId, status: j.status, description: j.description, price: num(j.price) || undefined, materials: num(j.materials) || undefined, extra: num(j.extra) || undefined, profit: j.status === 'closed' ? profitOf(j) : undefined, paid: paidOf(j) || undefined, due: dueOf(j) || undefined, start: j.tStart, end: j.tEnd, duration_min: durOf(j) || undefined, source: sourceOf(j), notes: j.notes }); };

// ---------- הכלים של הסוכן ----------
async function upsertClient(a) {
  const r = resolveClient(a);
  if (r.ambiguous) return { error: 'כמה לקוחות מתאימים – שאל את המשתמש מי מהם', candidates: r.ambiguous };
  let c = r.client, created = false;
  if (!c) {
    if (!a.client_name && !a.phone) return { error: 'חסר שם או טלפון' };
    c = { id: uid(), name: a.client_name || a.phone, phone: '', address: '', nationality: '', origin: '', referredBy: '', notes: '' }; created = true;
  } else c = { ...c };
  if (a.client_name && created === false && a.rename) c.name = a.client_name;
  if (a.phone && !normPhone(c.phone)) c.phone = a.phone; else if (a.phone && normPhone(a.phone) !== normPhone(c.phone) && !c.phone2) c.phone2 = a.phone;
  if (a.address) c.address = a.address;
  if (a.nationality) c.nationality = a.nationality;
  if (a.notes) c.notes = c.notes ? c.notes + ' · ' + a.notes : a.notes;
  const sp = a.source_text || a.source ? parseSource(a.source_text || a.source) : null;
  const src = (sp && sp.source) || '';
  if (src && !c.origin && sp.ctype !== 'returning') { c.origin = src; c.referredBy = a.referred_by || sp.referredBy || c.referredBy; }
  else if (a.referred_by && !c.referredBy) c.referredBy = a.referred_by;
  await aSave('clients', c);
  return { ok: true, created, ...clientBrief(c) };
}

async function upsertJob(a) {
  const existing = a.job_id ? S.jobs.find(j => j.id === a.job_id) : null;
  if (a.job_id && !existing) return { error: 'העבודה לא נמצאה' };
  let c = null, newClient = false;
  if (existing && !a.client_name && !a.client_id && !a.phone) c = clientById(existing.clientId);
  else {
    const r = resolveClient(a);
    if (r.ambiguous) return { error: 'כמה לקוחות מתאימים – שאל את המשתמש מי מהם', candidates: r.ambiguous };
    c = r.client;
  }
  if (!c) {
    if (!a.client_name && !a.phone) return { error: 'צריך שם לקוח או טלפון' };
    c = { id: uid(), name: a.client_name || a.phone, phone: a.phone || '', address: a.address || '', nationality: a.nationality || '', origin: '', referredBy: '', notes: '' };
    newClient = true;
  } else c = { ...c };
  const jobId = existing ? existing.id : uid();
  // לקוח חוזר = כבר הייתה לו עבודה שנסגרה (לא כולל העבודה הזו)
  const returning = S.jobs.some(j => j.clientId === c.id && j.status === 'closed' && j.id !== jobId && j.date <= (a.date || (existing && existing.date) || today()));
  const sp = a.source_text || a.source ? parseSource(a.source_text || a.source) : null;
  const src = (sp && sp.source) || '';
  if (!returning && src && !c.origin) { c.origin = src; c.referredBy = a.referred_by || sp.referredBy || ''; }
  if (a.phone && !normPhone(c.phone)) c.phone = a.phone;
  if (a.address) c.address = a.address;
  if (a.nationality) c.nationality = a.nationality;
  await aSave('clients', c);

  const base = existing ? structuredClone(existing) : { id: jobId, date: today(), status: 'closed', payments: [], tStart: '', tEnd: '', description: '', price: 0, materials: 0, extra: 0, dur: 0, source: '', referredBy: '', ctype: '', notes: '' };
  const j = base;
  j.clientId = c.id;
  if (a.date) j.date = okDate(a.date);
  if (a.status && STATUS[a.status]) j.status = a.status;
  if (a.description !== undefined) j.description = a.description;
  if (a.price !== undefined) j.price = num(a.price);
  if (a.materials !== undefined) j.materials = num(a.materials);
  if (a.extra !== undefined) j.extra = num(a.extra);
  if (a.start !== undefined) j.tStart = hhmm(a.start);
  if (a.end !== undefined) j.tEnd = hhmm(a.end);
  if (a.duration_min !== undefined && !(j.tStart && j.tEnd)) j.dur = Math.round(num(a.duration_min));
  if (j.tStart && j.tEnd) j.dur = 0;
  if (a.notes) j.notes = j.notes ? j.notes + ' · ' + a.notes : a.notes;
  if (a.lost_reason) j.lostReason = a.lost_reason;
  if (!returning && src) { j.source = src; j.referredBy = a.referred_by || (sp && sp.referredBy) || ''; }
  if (j.status !== 'closed') j.payments = [];
  else if (a.paid || a.paid_amount !== undefined) {
    const method = a.pay_method || (j.payments[0] && j.payments[0].method) || 'מזומן';
    const total = num(j.price), have = paidOf(j);
    let add = 0;
    if (a.paid === 'none') j.payments = [];
    else if (a.paid_amount !== undefined) add = num(a.paid_amount);
    else if (a.paid === 'full') add = Math.max(0, total - have);
    if (add > 0) j.payments.push({ date: okDate(a.pay_date || j.date), amount: add, method });
  }
  if (j.imported) j.edited = true;
  j.dateApprox = false;
  await aSave('jobs', j);
  const brief = jobBrief(j);
  return { ok: true, updated: !!existing, ...brief, client_is: newClient ? 'לקוח חדש' : returning ? 'לקוח חוזר (זוהה אוטומטית)' : 'לקוח קיים', source_recorded: returning ? 'לקוח חוזר' : j.source || c.origin || '' };
}

async function toolAddPayment(a) {
  const j = S.jobs.find(x => x.id === a.job_id);
  if (!j) return { error: 'העבודה לא נמצאה' };
  const n = { ...j, payments: [...(j.payments || []), { date: okDate(a.date), amount: num(a.amount), method: a.method || 'מזומן' }] };
  if (n.imported) n.edited = true;
  await aSave('jobs', n);
  return { ok: true, ...jobBrief(n) };
}

function toolFindJobs(a) {
  let list = [...S.jobs];
  if (a.client_name || a.client_id) { const r = resolveClient(a); if (r.client) list = list.filter(j => j.clientId === r.client.id); else if (r.ambiguous) list = list.filter(j => r.ambiguous.some(x => x.client_id === j.clientId)); else return { jobs: [] }; }
  if (a.date_from) list = list.filter(j => j.date >= a.date_from);
  if (a.date_to) list = list.filter(j => j.date <= a.date_to);
  if (a.status) list = list.filter(j => j.status === a.status);
  if (a.unpaid_only) list = list.filter(j => dueOf(j) > 0);
  list.sort(byDateDesc);
  return { count: list.length, jobs: list.slice(0, a.limit || 30).map(jobBrief) };
}

async function toolEvent(a) {
  if (a.delete) { const e = S.events.find(x => x.id === a.event_id); if (!e) return { error: 'האירוע לא נמצא' }; await aRemove('events', e.id); return { ok: true, deleted: e.title }; }
  const ex = a.event_id ? S.events.find(x => x.id === a.event_id) : null;
  if (a.event_id && !ex) return { error: 'האירוע לא נמצא' };
  const e = ex ? { ...ex } : { id: uid(), title: '', date: today(), allDay: false, start: '', end: '', color: 'blue', clientId: '', clientName: '', address: '', notes: '' };
  if (a.title !== undefined) e.title = a.title;
  if (a.date) e.date = okDate(a.date);
  if (a.all_day !== undefined) e.allDay = !!a.all_day;
  if (a.start !== undefined) e.start = hhmm(a.start);
  if (a.end !== undefined) e.end = hhmm(a.end);
  if (a.duration_min && e.start && a.end === undefined) e.end = min2hm((hm2min(e.start) + a.duration_min) % 1440);
  if (!e.allDay && e.start && !e.end) e.end = min2hm((hm2min(e.start) + 60) % 1440);
  if (e.allDay) { e.start = ''; e.end = ''; }
  if (a.client_name) { const r = resolveClient(a); e.clientName = r.client ? r.client.name : a.client_name; e.clientId = r.client ? r.client.id : ''; if (!e.address && r.client) e.address = r.client.address || ''; if (!e.title) e.title = e.clientName; }
  if (a.address) e.address = a.address;
  if (a.notes) e.notes = a.notes;
  if (a.color && EV_COLORS.some(c => c[0] === a.color)) e.color = a.color;
  if (!e.title) e.title = 'אירוע';
  // התנגשות עם אירועים אחרים באותה שעה
  let clash = [];
  if (!e.allDay && e.start) clash = S.events.filter(x => x.id !== e.id && x.date === e.date && x.start && hm2min(x.start) < hm2min(e.end || '23:59') && hm2min(x.end || min2hm(hm2min(x.start) + 60)) > hm2min(e.start)).map(x => `${x.title} ${x.start}-${x.end}`);
  await aSave('events', e);
  return { ok: true, event_id: e.id, title: e.title, date: e.date, day: DAYS[dow(e.date)], start: e.start, end: e.end, all_day: e.allDay, clashes_with: clash.length ? clash : undefined };
}

function toolFindEvents(a) {
  const from = a.date_from || today(), to = a.date_to || addDays(from, 14);
  const evs = S.events.filter(e => e.date >= from && e.date <= to).sort((x, y) => x.date.localeCompare(y.date) || (x.start || '').localeCompare(y.start || ''));
  const jobs = S.jobs.filter(j => j.date >= from && j.date <= to && j.tStart).map(j => ({ kind: 'job', job_id: j.id, date: j.date, start: j.tStart, end: j.tEnd, title: (clientById(j.clientId) || {}).name }));
  return { events: evs.map(e => strip({ event_id: e.id, date: e.date, day: DAYS[dow(e.date)], title: e.title, start: e.start, end: e.end, all_day: e.allDay || undefined, client: e.clientName, address: e.address, notes: e.notes })), jobs_with_times: jobs };
}

async function toolTimer(a) {
  const t = S.settings.timer, now = Date.now();
  if (a.action === 'status') {
    if (!t) return { running: false };
    const s = new Date(t.start);
    return { running: true, kind: t.kind, since: `${pad(s.getHours())}:${pad(s.getMinutes())}`, minutes: Math.round((now - t.start) / 60000), client: t.clientName, store: t.store };
  }
  if (a.action === 'cancel') { S.settings.timer = null; await saveSettings(); return { ok: true }; }
  if (a.action === 'start_job' || a.action === 'start_trip') {
    const kind = a.action === 'start_job' ? 'job' : 'trip';
    S.settings.timer = strip({ kind, start: atToMs(a.at), clientName: a.client_name, store: a.store });
    await saveSettings();
    return { ok: true, started: kind === 'job' ? 'אצל לקוח' : 'נסיעה לקניות', at: a.at || nowHM(), replaced: t ? true : undefined };
  }
  if (a.action === 'finish') {
    if ((a.client_name || a.client_id) && (!t || t.kind === 'trip') && a.what !== 'trip') {   // סיימתי אצל לקוח בלי שהופעל טיימר (או שרץ טיימר קניות)
      const to = hhmm(a.at) || nowHM(), from = hhmm(a.start) || '';
      const r = await upsertJob({ ...a, date: okDate(a.date), start: from, end: to, status: a.status || 'closed' });
      if (r.ok) { r.finished_at = to; r.no_timer = true; if (from) r.timer_minutes = spanMin(from, to); else r.hint = 'אין שעת התחלה בעבודה – אפשר להשלים אותה בעבודה'; }
      return r;
    }
    if (!t) return { error: 'אין טיימר רץ' };
    const s = new Date(t.start), date = ymd(s), from = `${pad(s.getHours())}:${pad(s.getMinutes())}`, to = hhmm(a.at) || nowHM();
    const minutes = spanMin(from, to);
    if (t.kind === 'trip') {
      const p = { id: uid(), date, store: a.store || t.store || '', amount: num(a.amount), method: a.method || '', leave: from, back: to, minutes: 0, note: a.notes || '' };
      await aSave('purchases', p);
      S.settings.timer = null; await saveSettings();
      return { ok: true, saved: 'נסיעה / קנייה', store: p.store, amount: p.amount || undefined, from, to, minutes, hint: p.amount ? undefined : 'לא נרשם סכום' };
    }
    const name = a.client_name || t.clientName;
    if (!name && !a.client_id) return { error: 'מי הלקוח? שאל את המשתמש (הטיימר עדיין רץ)', timer_minutes: minutes };
    const r = await upsertJob({ ...a, client_name: name, date, start: from, end: to, status: a.status || 'closed' });
    if (r.ok) { S.settings.timer = null; await saveSettings(); r.timer_minutes = minutes; }
    return r;
  }
  return { error: 'פעולה לא מוכרת' };
}

async function toolDonation(a) {
  return toolMoney({ ledger: 'personal', kind: 'out', amount: a.amount, category: 'צדקה / מעשר', date: a.date, time: a.time, note: a.to || a.note || '' });
}
function toolSummary(a) {
  if (a.period === 'week') return weekSummary(okDate(a.date));
  return daySummary(okDate(a.date));
}

async function toolDayLog(a) { return dayLog(a.action, { date: a.date, time: a.time, kind: a.kind, start: a.start, end: a.end, minutes: a.minutes }, aSave); }
async function toolWorkday(a) {
  const date = okDate(a.date);
  const ex = S.workdays.find(w => w.date === date);
  const w = ex ? { ...ex } : { id: uid(), date, start: '', end: '', minutes: 0, note: '', off: false };
  if (a.action === 'get') return { date, start: w.start, end: w.end, off: w.off, shift_min: dayStats(date).shift, work_min: dayStats(date).work, travel_min: dayStats(date).travel };
  if (a.action === 'start') w.start = hhmm(a.time) || nowHM();
  else if (a.action === 'end') w.end = hhmm(a.time) || nowHM();
  else if (a.action === 'off') { w.off = true; w.note = a.note || w.note || 'חופש'; }
  else if (a.action === 'set') { if (a.start !== undefined) w.start = hhmm(a.start); if (a.end !== undefined) w.end = hhmm(a.end); if (a.note !== undefined) w.note = a.note; if (a.off !== undefined) w.off = !!a.off; }
  w.imported = false;
  await aSave('workdays', w);
  const st = dayStats(date);
  return { ok: true, date, start: w.start, end: w.end, off: w.off || undefined, shift_min: st.shift, work_at_clients_min: st.work, shopping_travel_min: st.travel };
}

async function toolPurchase(a) {
  const p = { id: uid(), date: okDate(a.date), store: a.store || '', amount: num(a.amount), method: a.method || '', leave: hhmm(a.leave), back: hhmm(a.back), minutes: 0, note: [a.items, a.notes].filter(Boolean).join(' · ') };
  if (!(p.leave && p.back)) p.minutes = Math.round(num(a.minutes));
  await aSave('purchases', p);
  return { ok: true, purchase_id: p.id, date: p.date, store: p.store, amount: p.amount, items: p.note || undefined, method: p.method, minutes: tripMin(p) };
}

async function toolMoney(a) {
  const ledger = a.ledger === 'personal' ? 'personal' : 'biz', kind = a.kind === 'in' ? 'in' : 'out';
  const st = S.settings, cats = ledger === 'biz' ? (kind === 'in' ? st.bizInCats : st.bizOutCats) : (kind === 'in' ? st.personalInCats : st.personalOutCats);
  const cat = cats.find(c => c === a.category) || cats.find(c => a.category && (c.includes(a.category) || a.category.includes(c))) || cats[cats.length - 1];
  const m = { id: uid(), ledger, kind, date: okDate(a.date), amount: num(a.amount), category: cat, note: a.note || (cat !== a.category ? a.category || '' : ''), account: ledger === 'biz' ? (a.account === 'cash' ? 'cash' : 'bank') : '' };
  if (hhmm(a.time)) m.time = hhmm(a.time);
  if (m.amount <= 0) return { error: 'סכום לא תקין' };
  await aSave('money', m);
  return { ok: true, ledger, kind, amount: m.amount, category: m.category, account: m.account || undefined, date: m.date };
}

function periodReport(a) {
  const from = a.date_from || today().slice(0, 8) + '01', to = a.date_to || today();
  const jobs = S.jobs.filter(j => j.date >= from && j.date <= to), sm = summarize(jobs);
  const ct = clientTypes();
  const closed = jobs.filter(j => j.status === 'closed');
  const days = new Set([...jobs.map(j => j.date), ...S.purchases.filter(p => p.date >= from && p.date <= to).map(p => p.date), ...S.workdays.filter(w => w.date >= from && w.date <= to).map(w => w.date)]);
  const ds = [...days].map(dayStats);
  const pur = S.purchases.filter(p => p.date >= from && p.date <= to), byStore = {};
  pur.forEach(p => { const k = p.store || 'לא צוין'; byStore[k] = (byStore[k] || 0) + num(p.amount); });
  const be = bizEntries().filter(e => e.date >= from && e.date <= to);
  const bySrc = {};
  closed.forEach(j => { const k = sourceOf(j) || 'לא ידוע'; bySrc[k] = (bySrc[k] || 0) + 1; });
  const worked = ds.filter(x => x.total > 0);
  return {
    from, to, inquiries: sm.leads, closed_jobs: sm.closed, revenue: sm.revenue, materials_and_extra: sm.materials, gross_profit: sm.profit, unpaid_balance: sm.due,
    new_clients_jobs: closed.filter(j => ct.get(j.id) === 'new').length, returning_clients_jobs: closed.filter(j => ct.get(j.id) === 'returning').length, jobs_by_source: bySrc,
    hours: { total_min: sum(worked, x => x.total), at_clients_min: sum(ds, x => x.work), in_stores_min: sum(ds, x => x.travel), on_the_road_min: sum(ds, x => x.road), prayer_during_work_min: sum(ds, x => x.prayerIn), work_days: worked.length, profit_per_hour: worked.length && sum(worked, x => x.total) ? Math.round(sm.profit / (sum(worked, x => x.total) / 60)) : 0 },
    purchases: { total: sum(pur, p => num(p.amount)), count: pur.length, by_store: byStore, list: pur.slice(-40).map(p => strip({ date: p.date, store: p.store, amount: num(p.amount), items: p.note })) },
    donations: sum(ds, x => x.cash.donations),
    by_day: [...ds].sort((x, y) => x.date.localeCompare(y.date)).filter(x => x.total || x.profit).slice(-31).map(x => strip({ date: x.date, from: x.start, to: x.end, total_min: x.total, clients_min: x.work, stores_min: x.travel, road_min: x.road, net_from_jobs: x.profit })),
    business_cashflow: { in: sum(be.filter(e => e.kind === 'in'), e => e.amount), out: sum(be.filter(e => e.kind === 'out'), e => e.amount) },
  };
}

function toolCalc(a) {
  const ex = String(a.expression || '').replace(/,/g, '').replace(/×/g, '*').replace(/÷/g, '/');
  if (!/^[\d\s+\-*/().%]+$/.test(ex)) return { error: 'ביטוי לא חוקי' };
  try { const v = Function('"use strict";return (' + ex + ')')(); return { result: Math.round(v * 100) / 100 }; } catch (_) { return { error: 'ביטוי לא חוקי' }; }
}

async function toolDelete(a) {
  const map = { job: ['jobs', 'עבודה'], event: ['events', 'אירוע'], purchase: ['purchases', 'קנייה'], money: ['money', 'תנועה'], client: ['clients', 'לקוח'] };
  const [store, label] = map[a.kind] || [];
  if (!store) return { error: 'סוג לא מוכר' };
  const obj = S[store].find(x => x.id === a.id);
  if (!obj) return { error: 'לא נמצא' };
  const name = obj.title || obj.name || (clientById(obj.clientId) || {}).name || obj.store || obj.category || '';
  if (!confirm(`הסוכן מבקש למחוק ${label}: ${name}\nלמחוק?`)) return { cancelled: true, note: 'המשתמש סירב' };
  if (store === 'clients' && S.jobs.some(j => j.clientId === a.id)) return { error: 'ללקוח יש עבודות – לא נמחק' };
  await aRemove(store, a.id);
  return { ok: true, deleted: name };
}

function toolFindClients(a) {
  const q = a.query || '';
  const res = clientSearch(q, 10);
  const byPhone = findByPhone(q).filter(c => !res.includes(c));
  return { clients: [...byPhone, ...res].slice(0, 10).map(clientBrief) };
}

function toolOpen(a) {
  const h = String(a.hash || '');
  if (!/^#[a-z]+/.test(h)) return { error: 'כתובת לא חוקית' };
  go(h); return { ok: true };
}

const AG_TOOLS = [
  { name: 'find_clients', description: 'חיפוש לקוחות לפי שם, טלפון או כתובת. מחזיר גם אם הלקוח חדש/חוזר, חוב פתוח והיסטוריה.', input_schema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] }, run: toolFindClients },
  { name: 'save_client', description: 'יצירה או עדכון של לקוח (בלי עבודה).', input_schema: { type: 'object', properties: { client_id: { type: 'string' }, client_name: { type: 'string' }, phone: { type: 'string' }, address: { type: 'string' }, nationality: { type: 'string', description: 'ישראלי / אמריקאי / אנגלי / חוצניק' }, source_text: { type: 'string', description: 'איך הגיע, בלשון חופשית: וואטסאפ, אימייל, המלצה מכהן, אחי, עיתון…' }, referred_by: { type: 'string' }, notes: { type: 'string' } } }, run: upsertClient },
  { name: 'save_job', description: 'יצירה או עדכון של עבודה/פנייה. מזהה לבד לקוח קיים (לפי שם/טלפון) ואם הוא חדש או חוזר, ומשייך מקור הגעה. status: closed=בוצעה, open=פנייה/הצעת מחיר בבירור, lost=לא נסגרה. paid: full / partial / none.', input_schema: { type: 'object', properties: { job_id: { type: 'string', description: 'רק לעדכון עבודה קיימת' }, client_id: { type: 'string' }, client_name: { type: 'string' }, phone: { type: 'string' }, address: { type: 'string' }, nationality: { type: 'string' }, date: { type: 'string', description: 'YYYY-MM-DD' }, status: { type: 'string', enum: ['closed', 'open', 'lost'] }, description: { type: 'string' }, price: { type: 'number' }, materials: { type: 'number' }, extra: { type: 'number' }, start: { type: 'string', description: 'HH:MM נכנסתי' }, end: { type: 'string', description: 'HH:MM יצאתי' }, duration_min: { type: 'number' }, source_text: { type: 'string' }, referred_by: { type: 'string' }, paid: { type: 'string', enum: ['full', 'partial', 'none'] }, paid_amount: { type: 'number' }, pay_method: { type: 'string', description: 'מזומן / ביט / פייבוקס / העברה בנקאית / צ׳ק / אשראי' }, lost_reason: { type: 'string' }, notes: { type: 'string' } } }, run: upsertJob },
  { name: 'add_payment', description: 'רישום תשלום שהתקבל על עבודה קיימת.', input_schema: { type: 'object', properties: { job_id: { type: 'string' }, amount: { type: 'number' }, method: { type: 'string' }, date: { type: 'string' } }, required: ['job_id', 'amount'] }, run: toolAddPayment },
  { name: 'find_jobs', description: 'חיפוש עבודות לפי לקוח / תאריכים / סטטוס / רק לא שולמו.', input_schema: { type: 'object', properties: { client_name: { type: 'string' }, client_id: { type: 'string' }, date_from: { type: 'string' }, date_to: { type: 'string' }, status: { type: 'string', enum: ['closed', 'open', 'lost'] }, unpaid_only: { type: 'boolean' }, limit: { type: 'number' } } }, run: toolFindJobs },
  { name: 'save_event', description: 'יצירה, הזזה, עדכון או מחיקה של אירוע ביומן. להזזה: event_id + date/start/end חדשים. מחזיר clashes_with אם יש התנגשות.', input_schema: { type: 'object', properties: { event_id: { type: 'string' }, delete: { type: 'boolean' }, title: { type: 'string' }, date: { type: 'string' }, start: { type: 'string' }, end: { type: 'string' }, duration_min: { type: 'number' }, all_day: { type: 'boolean' }, client_name: { type: 'string' }, address: { type: 'string' }, notes: { type: 'string' }, color: { type: 'string', enum: EV_COLORS.map(c => c[0]) } } }, run: toolEvent },
  { name: 'find_events', description: 'אירועים ביומן בטווח תאריכים (ברירת מחדל: השבועיים הקרובים).', input_schema: { type: 'object', properties: { date_from: { type: 'string' }, date_to: { type: 'string' } } }, run: toolFindEvents },
  { name: 'timer', description: 'טיימר: start_job (הגעתי ללקוח), start_trip (יצאתי לקניות), finish (סיימתי אצל הלקוח / חזרתי מהקניות – שומר עבודה או קנייה עם השעות), cancel, status. at = שעה HH:MM אם המשתמש אמר שהתחיל/סיים בשעה אחרת מעכשיו. בסיום עבודה אפשר להעביר את כל שדות save_job (price, materials, paid…). בסיום קניות: store, amount, method.', input_schema: { type: 'object', properties: { action: { type: 'string', enum: ['start_job', 'start_trip', 'finish', 'cancel', 'status'] }, at: { type: 'string' }, start: { type: 'string', description: 'HH:MM – רק ב-finish בלי טיימר: מתי הגעתי ללקוח' }, what: { type: 'string', enum: ['job', 'trip'], description: 'ב-finish: מה מסיימים, אם יש עמימות' }, client_name: { type: 'string' }, store: { type: 'string' }, amount: { type: 'number' }, method: { type: 'string' }, price: { type: 'number' }, materials: { type: 'number' }, description: { type: 'string' }, paid: { type: 'string', enum: ['full', 'partial', 'none'] }, paid_amount: { type: 'number' }, pay_method: { type: 'string' }, phone: { type: 'string' }, address: { type: 'string' }, source_text: { type: 'string' }, notes: { type: 'string' } }, required: ['action'] }, run: toolTimer },
  { name: 'day_log', description: 'סדר יום ותפילות: wake (קמתי), leave (יצאתי לעבודה), end (סיימתי את היום), pstart (התחלתי תפילה – kind: שחרית/מנחה/ערבית), pend (סיימתי תפילה), padd (תפילה שכבר הייתה: kind + start/end או minutes), get (סיכום היום: זמן עבודה, אצל לקוחות, תפילה, נטו). time=HH:MM אם לא עכשיו.', input_schema: { type: 'object', properties: { action: { type: 'string', enum: ['wake', 'leave', 'end', 'pstart', 'pend', 'padd', 'get'] }, kind: { type: 'string', enum: ['שחרית', 'מנחה', 'ערבית'] }, time: { type: 'string' }, start: { type: 'string' }, end: { type: 'string' }, minutes: { type: 'number' }, date: { type: 'string' } }, required: ['action'] }, run: toolDayLog },
  { name: 'workday', description: 'שעות יום העבודה: start (התחלתי/יצאתי לעבודה), end (סיימתי את היום), off (יום חופש), set, get. time=HH:MM אם לא עכשיו.', input_schema: { type: 'object', properties: { action: { type: 'string', enum: ['start', 'end', 'off', 'set', 'get'] }, date: { type: 'string' }, time: { type: 'string' }, start: { type: 'string' }, end: { type: 'string' }, note: { type: 'string' }, off: { type: 'boolean' } }, required: ['action'] }, run: toolWorkday },
  { name: 'add_purchase', description: 'רישום קנייה בחנות (חומרים) שכבר הייתה – חנות, מה קניתי (items), סכום, איך שולם, ושעות יציאה/חזרה (leave/back) או דקות.', input_schema: { type: 'object', properties: { store: { type: 'string' }, items: { type: 'string', description: 'מה קניתי' }, amount: { type: 'number' }, method: { type: 'string' }, date: { type: 'string' }, leave: { type: 'string' }, back: { type: 'string' }, minutes: { type: 'number' }, notes: { type: 'string' } }, required: ['amount'] }, run: toolPurchase },
  { name: 'add_donation', description: 'צדקה / תרומה / מעשר: כמה, למי (to), ומתי (time HH:MM, date).', input_schema: { type: 'object', properties: { amount: { type: 'number' }, to: { type: 'string', description: 'למי / לאיזה מוסד' }, time: { type: 'string' }, date: { type: 'string' } }, required: ['amount'] }, run: toolDonation },
  { name: 'summary', description: 'סיכום מלא של יום (period=day) או שבוע ראשון–שבת (period=week): שעות עבודה, אצל לקוחות, בחנויות, בדרכים, תפילה, כל הלקוחות והחנויות, וכסף: גבייה, חלקים, נטו, קניות, צדקה. date = יום כלשהו בתקופה.', input_schema: { type: 'object', properties: { period: { type: 'string', enum: ['day', 'week'] }, date: { type: 'string' } } }, run: toolSummary },
  { name: 'add_money', description: 'תנועה בתזרים: הוצאה/הכנסה עסקית או אישית (דלק, ביטוח, מעשר, שכר דירה…). ledger biz/personal, kind in/out, account cash/bank (עסקי בלבד).', input_schema: { type: 'object', properties: { ledger: { type: 'string', enum: ['biz', 'personal'] }, kind: { type: 'string', enum: ['in', 'out'] }, amount: { type: 'number' }, category: { type: 'string' }, account: { type: 'string', enum: ['cash', 'bank'] }, date: { type: 'string' }, note: { type: 'string' } }, required: ['ledger', 'kind', 'amount'] }, run: toolMoney },
  { name: 'report', description: 'חישוב סיכומים לטווח תאריכים: פניות, עבודות, הכנסות, חומרים, רווח, חובות, לקוחות חדשים/חוזרים, מקורות הגעה, שעות, קניות לפי חנות, תזרים. ברירת מחדל: החודש הנוכחי.', input_schema: { type: 'object', properties: { date_from: { type: 'string' }, date_to: { type: 'string' } } }, run: periodReport },
  { name: 'calc', description: 'מחשבון מדויק לחשבונות (+ - * / סוגריים). השתמש בו לכל חישוב שאינו טריוויאלי.', input_schema: { type: 'object', properties: { expression: { type: 'string' } }, required: ['expression'] }, run: toolCalc },
  { name: 'delete_item', description: 'מחיקה (המשתמש יתבקש לאשר): kind = job / event / purchase / money / client.', input_schema: { type: 'object', properties: { kind: { type: 'string', enum: ['job', 'event', 'purchase', 'money', 'client'] }, id: { type: 'string' } }, required: ['kind', 'id'] }, run: toolDelete },
  { name: 'undo_last', description: 'ביטול כל מה שהסוכן שינה בבקשה הקודמת (אם המשתמש אומר "בטל" / "טעיתי").', input_schema: { type: 'object', properties: {} }, run: agUndo },
  { name: 'open_screen', description: 'מעבר למסך באפליקציה: #home #cal?v=day&d=YYYY-MM-DD #jobs #clients #debts #reports #materials #cash/biz #hours #day #fill', input_schema: { type: 'object', properties: { hash: { type: 'string' } }, required: ['hash'] }, run: toolOpen },
];
const TOOL_LABEL = { find_clients: 'מחפש לקוחות', save_client: 'לקוח', save_job: 'עבודה', add_payment: 'תשלום', find_jobs: 'מחפש עבודות', save_event: 'יומן', find_events: 'בודק יומן', timer: 'טיימר', workday: 'שעות היום', day_log: 'סדר יום', add_purchase: 'קנייה', add_donation: 'צדקה', summary: 'מחשב סיכום', add_money: 'תזרים', report: 'מחשב סיכום', calc: 'מחשבון', delete_item: 'מחיקה', undo_last: 'ביטול', open_screen: 'פותח מסך' };
const READ_ONLY = new Set(['summary', 'find_clients', 'find_jobs', 'find_events', 'report', 'calc', 'open_screen']);

function agSystem() {
  const t = today(), now = new Date();
  const days = Array.from({ length: 15 }, (_, i) => { const d = addDays(t, i); return `${DAYS[dow(d)]} ${d}${i === 0 ? ' (היום)' : i === 1 ? ' (מחר)' : ''}`; }).join(' | ');
  const tm = S.settings.timer;
  const st = dayStats(t);
  return `אתה "הסוכן" – עוזר אישי וסוכן מקצועי ועצמאי בתוך אפליקציית ניהול העסק של הנדימן (עבודות, לקוחות, יומן, קניות חומרים, שעות עבודה, תזרים). המשתמש הוא בעל העסק, מדבר בעברית (לפעמים מוקלט, עם שגיאות תמלול). אתה מבצע פעולות באפליקציה דרך הכלים, לא רק מייעץ.

עכשיו: ${DAYS[now.getDay()]} ${t} שעה ${nowHM()}. אתמול: ${addDays(t, -1)}. השבוע התחיל ביום ראשון ${weekStart(t)}. ימים קרובים: ${days}.
טיימר: ${tm ? `רץ – ${tm.kind === 'job' ? 'אצל לקוח' : 'נסיעה לקניות'}${tm.clientName ? ' (' + tm.clientName + ')' : ''}${tm.store ? ' (' + tm.store + ')' : ''} מ-${new Date(tm.start).toTimeString().slice(0, 5)}` : 'לא רץ'}.
היום: ${st.start ? 'התחיל ' + st.start : 'עוד לא נרשמה התחלת יום'}${st.end ? ', סיים ' + st.end : ''}; ${st.jobs.length} עבודות.
מקורות הגעה: ${S.settings.sources.join(', ')}. אמצעי תשלום: ${S.settings.methods.join(', ')}. עיר: ${S.settings.city}.
${S.clients.length} לקוחות, ${S.jobs.length} עבודות באפליקציה.

כללים:
- פעל מיד כשהבקשה ברורה. שאל שאלה אחת קצרה רק כשחסר דבר שאי אפשר להסיק (למשל מי הלקוח כשמסיימים עבודה בלי שם). אל תבקש אישור לפעולות רגילות.
- "התחלתי לצאת לעבודה / יצאתי מהבית" → workday start. "סיימתי את היום" → workday end. "יצאתי לקניות" → timer start_trip. "סיימתי קניות / חזרתי" → timer finish (store, amount אם נאמרו). "אני בדרך ללקוח" אחרי קניות → סגור את טיימר הקניות (finish) ואמור כמה זמן נמשכו הקניות. "הגעתי ללקוח X" → timer start_job. "סיימתי אצל הלקוח / שמתי באוטו" → timer finish עם כל הפרטים (סכום, חומרים, תשלום). "כמה זמן הייתי אצל הלקוח" → timer finish/status או find_jobs ותענה במספרים.
- סדר יום (כלי day_log): "קמתי" → wake. "יצאתי לעבודה" → leave (או workday start). "התחלתי מנחה/שחרית/ערבית / הולך להתפלל" → pstart. "סיימתי להתפלל" → pend. "התפללתי מנחה 15 דקות" → padd. "סיימתי את היום" → end. "כמה זמן עבדתי / כמה בתפילה / מה הנטו" → day_log get ותענה במספרים: זמן עבודה כולל, אצל לקוחות, תפילה, ונטו בלי תפילה.
- משפט אחד יכול לכלול כמה פעולות ("סיימתי אצל משפחת כהן לפני 10 דקות, ועכשיו יוצא לקניות"): בצע את כולן לפי הסדר, כל אחת עם השעה שלה. חשב שעות יחסיות מהשעה שמופיעה למעלה ("לפני 10 דקות" = עכשיו פחות 10; "לפני חצי שעה"; "בשעה 9"). הסיום של הראשונה לפני ההתחלה של השנייה. סיום אצל לקוח שלא הופעל לו טיימר: timer finish עם client_name ו-at (ואם נאמר מתי הגיע – start). אם רץ טיימר אצל לקוח והמשתמש יוצא לקניות – קודם finish לעבודה (at = שעת היציאה) ורק אז start_trip. אם נאמר רק שעת התחלה/סיום בדיעבד, תשמור בכל זאת ותציין מה חסר (למשל סכום).
- אם המשתמש אומר שהתחיל/סיים לפני X דקות או בשעה מסוימת – חשב את השעה והעבר ב-at/time/start/end (פורמט HH:MM).
- תאריכים יחסיים (מחר, יום שלישי הבא) לפי הרשימה למעלה, בפורמט YYYY-MM-DD. כשאין שעת סיום לאירוע – שעה.
- לקוח: save_job/save_event מזהים לקוח קיים לפי שם/טלפון ומסמנים לבד חדש/חוזר ומקור. העבר source_text כפי שהמשתמש אמר ("וואטסאפ", "המלצה מכהן", "מייל", "אחי"). אם מוחזר candidates – שאל מי מהם. בלקוח חוזר אל תשאל מאיפה הגיע.
- שלח סכומים בשקלים כמספרים. חומרים = עלות חומרים שקניתי. רווח = גבייה פחות חומרים והוצאות.
- להזזת פגישה: find_events ואז save_event עם event_id. אם יש clashes_with – ציין זאת.
- חשבונות: קח נתונים מ-report / find_jobs, וחשב בעזרת calc. אל תמציא מספרים שאין לך.
- מחיקה רק כשהמשתמש מבקש במפורש. "בטל" / "טעיתי" → undo_last.
- דיווח ארוך על יום שלם (בדרך כלל מוקלט): "קמתי ב-7:15, יצאתי לתפילה ב-8, חזרתי ב-10, תרמתי 20 שקל לצדקה לX, יצאתי לעבודה, אחרי 10 דקות הייתי אצל הלקוח, הייתי שעה, גביתי…, החלקים עלו…, נסעתי לאקה, קניתי…". עבור על הסיפור לפי הסדר ורשום כל אירוע עם השעה שלו (שעות שלא נאמרו – חשב מהקודמת: "אחרי 10 דקות", "הייתי שעה"). אירועים שכבר הסתיימו נרשמים ישירות ולא בטיימר: קימה/יציאה לעבודה/סיום → day_log עם time; תפילה שהייתה → day_log padd (בבוקר = שחרית); ביקור אצל לקוח → save_job עם start, end, description, price (כמה גבה), materials (כמה עלו החלקים), paid ו-pay_method אם נאמר; קנייה → add_purchase עם store, items, amount, leave/back; צדקה → add_donation. זמן נסיעה ללקוח לא צריך לרשום – האפליקציה מחשבת "בדרכים" לבד מהפערים. רק אם המשתמש אומר שהוא נמצא עכשיו אצל לקוח או בקניות – הפעל טיימר. אם לא נאמר שם הלקוח – שאל בסוף (אחרי שרשמת את כל השאר), או רשום "לקוח" ושאל. לפני שאתה רושם עבודה ללקוח שכבר נרשמה לו עבודה באותו יום – find_jobs ועדכן אותה (job_id) במקום לכפול. בסוף: summary (day) ותן סיכום קצר: שעות עבודה, אצל לקוחות / בחנויות / בדרכים, גבייה, חלקים, נטו, ומה חסר.
- "כמה נשאר לי נטו / כמה עבדתי היום / השבוע / כמה זמן בדרכים / בחנויות" → summary (day או week). לחודש או טווח אחר → report (יש בו by_day ופירוט קניות). נטו = הגבייה פחות החלקים. קניות בחנויות מוצגות בנפרד (הן בדרך כלל אותם חלקים), אל תחסיר אותן פעמיים.
- צדקה / תרומה / מעשר → add_donation (סכום, למי, שעה). הוצאה אישית אחרת → add_money personal.
- תשובה קצרה בעברית (עד 3-4 שורות), עם הפרטים החשובים: מה נשמר, סכומים, שעות, ומה עוד חסר. בלי מבוא ובלי "בשמחה".`;
}

// ---------- קריאה ל-Claude ----------
async function callClaude(messages) {
  const st = S.settings;
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': st.aiKey, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' },
    body: JSON.stringify({ model: st.aiModel || 'claude-sonnet-5-5', max_tokens: 4096, system: agSystem(), tools: AG_TOOLS.map(({ run, ...t }) => t), messages }),
  });
  if (!r.ok) {
    let msg = ''; try { msg = (await r.json()).error.message; } catch (_) { /* ignore */ }
    const e = new Error(r.status === 401 ? 'מפתח ה-API לא תקין' : r.status === 429 ? 'יותר מדי בקשות – נסה שוב בעוד רגע' : msg || 'שגיאה ' + r.status); e.status = r.status; throw e;
  }
  return r.json();
}

function trimHistory() {
  // משאיר את ~30 ההודעות האחרונות, ומתחיל תמיד מהודעת משתמש רגילה
  while (AG.msgs.length > 30) {
    AG.msgs.shift();
    while (AG.msgs.length && !(AG.msgs[0].role === 'user' && typeof AG.msgs[0].content === 'string')) AG.msgs.shift();
  }
}

async function runTool(name, input) {
  const tool = AG_TOOLS.find(t => t.name === name);
  if (!tool) return { error: 'כלי לא מוכר' };
  try { return await tool.run(input || {}); } catch (e) { return { error: String(e.message || e) }; }
}

async function agentTurn(text) {
  AG.cur = []; let changed = false;
  AG.msgs.push({ role: 'user', content: text });
  trimHistory();
  const start = AG.msgs.length;
  try {
    for (let i = 0; i < 30; i++) {
      const res = await callClaude(AG.msgs);
      AG.msgs.push({ role: 'assistant', content: res.content });
      const uses = res.content.filter(b => b.type === 'tool_use');
      const said = res.content.filter(b => b.type === 'text').map(b => b.text).join('\n').trim();
      if (!uses.length) { if (said) agPush('bot', said); break; }
      if (said) agPush('bot', said);
      const results = [];
      for (const u of uses) {
        const out = await runTool(u.name, u.input);
        if (!READ_ONLY.has(u.name) && !out.error) { changed = true; agPush('act', agActLabel(u, out)); }
        results.push({ type: 'tool_result', tool_use_id: u.id, content: JSON.stringify(out) });
      }
      AG.msgs.push({ role: 'user', content: results });
    }
  } catch (e) {
    AG.msgs.length = start - 1; // לא משאירים הודעה תלויה
    throw e;
  } finally {
    if (AG.cur.length) AG.journal.push(AG.cur);
    AG.cur = null;
    if (changed) { try { render(); } catch (_) { /* ignore */ } }
  }
}

function agActLabel(u, out) {
  const n = u.name, a = u.input || {};
  if (n === 'save_job') return `${out.updated ? 'עודכנה' : 'נשמרה'} עבודה · ${out.client || ''}${out.price ? ' · ' + money(out.price) : ''}${out.client_is ? ' · ' + out.client_is : ''}`;
  if (n === 'save_client') return `${out.created ? 'לקוח חדש' : 'עודכן לקוח'} · ${out.name || ''}`;
  if (n === 'add_payment') return `תשלום ${money(num(a.amount))} · ${out.client || ''}`;
  if (n === 'save_event') return out.deleted ? `נמחק מהיומן: ${out.deleted}` : `יומן · ${out.title} · ${fmtDM(out.date)}${out.start ? ' ' + out.start + (out.end ? '–' + out.end : '') : ''}`;
  if (n === 'timer') return a.action === 'finish' ? (out.saved ? `נשמרה ${out.saved}` : `נשמרה עבודה · ${out.client || ''}`) + (out.timer_minutes ? ' · ' + fmtDur(out.timer_minutes) : out.minutes ? ' · ' + fmtDur(out.minutes) : '') : a.action === 'cancel' ? 'הטיימר בוטל' : `טיימר התחיל · ${out.started || ''}${out.at ? ' ' + out.at : ''}`;
  if (n === 'day_log') return ({ wake: 'קמתי', leave: 'יצאתי לעבודה', end: 'סיימתי יום', pstart: 'התחילה ' + (a.kind || 'תפילה'), pend: 'תפילה הסתיימה', padd: 'תפילה נרשמה', get: 'סדר יום' })[a.action] + (a.time ? ' · ' + a.time : '');
  if (n === 'workday') return `שעות היום · ${out.start || '—'}${out.end ? '–' + out.end : ''}${out.off ? ' · חופש' : ''}`;
  if (n === 'add_purchase') return `קנייה · ${out.store || ''} · ${money(out.amount)}${out.items ? ' · ' + out.items : ''}`;
  if (n === 'add_donation') return `צדקה · ${money(out.amount)}${a.to ? ' · ' + a.to : ''}`;
  if (n === 'add_money') return `${out.kind === 'in' ? 'הכנסה' : 'הוצאה'} · ${out.category} · ${money(out.amount)}`;
  if (n === 'delete_item') return out.deleted ? 'נמחק: ' + out.deleted : 'לא נמחק';
  if (n === 'undo_last') return `בוטלו ${out.undone || 0} שינויים`;
  return TOOL_LABEL[n] || n;
}

// ---------- מצב בלי מפתח / בלי קליטה: פקודות בסיסיות ----------
function relAt(t) {   // "לפני 10 דקות" / "לפני חצי שעה" / "בשעה 9:30" -> HH:MM
  const back = n => min2hm((((hm2min(nowHM()) - n) % 1440) + 1440) % 1440);
  let m;
  if ((m = /לפני\s+(\d+)\s*דק/.exec(t))) return back(+m[1]);
  if (/לפני\s+חצי\s+שעה/.test(t)) return back(30);
  if (/לפני\s+שעה\s+וחצי/.test(t)) return back(90);
  if (/לפני\s+שעתיים/.test(t)) return back(120);
  if ((m = /לפני\s+(\d+)\s*שעות/.exec(t))) return back(+m[1] * 60);
  if (/לפני\s+שעה/.test(t)) return back(60);
  if ((m = /(?:ב|בשעה\s|מ|עד\s)-?(\d{1,2})[:.](\d{2})/.exec(t))) return hhmm(m[1] + ':' + m[2]);
  return '';
}
const cleanName = n => n.replace(/\s*(לפני|ב?שעה|עכשיו|ב-?\d|ו?יוצא|ו?הולך).*$/, '').trim();

async function localAgent(text) {
  const parts = text.replace(/\s+(ואז|ואחר כך|ועכשיו)\s+/g, ',').replace(/\s+ו(?=יוצא|יצאתי|הולך|הלכתי|בדרך)/g, ',').split(/[,.;]/).map(x => x.trim()).filter(Boolean);
  const out = [];
  for (const part of parts) {
    const r = await localClause(part);
    if (r === null) { if (parts.length === 1) return null; out.push(`לא הבנתי: "${part}"`); } else out.push(r);
  }
  return out.join('\n');
}

async function localClause(text) {
  const t = text.replace(/\s+/g, ' ').trim();
  const at = relAt(t);
  const act = async (name, input) => { const out = await runTool(name, input); if (!out.error && !READ_ONLY.has(name)) agPush('act', agActLabel({ name, input }, out)); return out; };
  AG.cur = [];
  try {
    if (/בטל|טעיתי/.test(t)) { const o = await act('undo_last', {}); return o.ok ? 'בוטל.' : 'אין מה לבטל.'; }
    const kindOf = /שחר/.test(t) ? 'שחרית' : /ערבית|מעריב/.test(t) ? 'ערבית' : 'מנחה';
    if (/^(קמתי|התעוררתי)|קמתי (ב|ל)/.test(t)) { const o = await act('day_log', { action: 'wake', time: at }); return `קמת ב-${o.wake}.`; }
    if (/(סיימתי|גמרתי).*(להתפלל|תפילה|מנחה|שחרית|ערבית|מעריב)/.test(t)) { const o = await act('day_log', { action: 'pend', time: at }); return o.error || `התפילה הסתיימה. סה״כ תפילה היום: ${fmtDur(o.prayer_min)}.`; }
    if (/(התחלתי|הולך|הלכתי|יוצא|יצאתי).*(להתפלל|תפילה|מנחה|שחרית|ערבית|מעריב)/.test(t)) { const o = await act('day_log', { action: 'pstart', kind: kindOf, time: at }); return o.error || `${kindOf} התחילה.`; }
    if (/(סיימתי|גמרתי|חזרתי).*(קניות|חנות|מהחנות)|בדרך ל(לקוח|עבודה)/.test(t) && S.settings.timer && S.settings.timer.kind === 'trip') { const amt = /(\d+)\s*(₪|שקל|ש״ח)/.exec(t); const o = await act('timer', { action: 'finish', at, amount: amt ? +amt[1] : 0 }); return o.error ? o.error : `הקניות נמשכו ${fmtDur(o.minutes)}.${o.amount ? '' : ' לא נרשם סכום.'}`; }
    const fin = !/קניות|חנות/.test(t) && /(?:סיימתי|גמרתי|יצאתי)\s+(?:את\s+)?(?:אצל|מ)\s*(.{2,30})/.exec(t);
    if (fin) {
      const name = cleanName(fin[1]);
      const o = await act('timer', { action: 'finish', at, client_name: name });
      return o.error ? o.error : `נשמר: אצל ${o.client || name} עד ${o.finished_at || at || nowHM()}${o.timer_minutes ? ' · ' + fmtDur(o.timer_minutes) + ' אצל הלקוח' : ' (אין שעת התחלה)'}. חסרים סכום ותשלום.`;
    }
    if (/סיימתי (את )?(היום|יום)|סוף יום|גמרתי להיום/.test(t)) { const o = await act('workday', { action: 'end', time: at }); return `סיימת ב-${o.end}. סה״כ ${fmtDur(o.shift_min)} היום.`; }
    if (/(התחלתי|יוצא|יצאתי|מתחיל).*(לעבודה|יום)|התחלת יום/.test(t) && !/קניות|לקוח/.test(t)) { const o = await act('workday', { action: 'start', time: at }); return `רשמתי התחלת יום ב-${o.start}.`; }
    if (/(יצאתי|הלכתי|יוצא|הולך|בדרך).*(קניות|חנות|לקנות)|התחלתי קניות/.test(t)) { const o = await act('timer', { action: 'start_trip', at }); return `טיימר קניות התחיל ב-${o.at}.`; }
    const arr = /(?:הגעתי|נכנסתי|התחלתי)\s+(?:ל|אצל\s+)?(?!לעבודה|יום)(.{2,25})/.exec(t);
    if (arr && /הגעתי|נכנסתי|אצל/.test(t)) { const name = cleanName(arr[1]); const o = await act('timer', { action: 'start_job', at, client_name: name }); return `טיימר התחיל אצל ${name} ב-${o.at}.`; }
    if (/(סיימתי|שמתי באוטו|יצאתי מ)/.test(t) && S.settings.timer && S.settings.timer.kind === 'job') { const o = await act('timer', { action: 'finish', at }); return o.error ? o.error + ' (בלי מפתח Claude אני מבין רק פקודות פשוטות)' : `נשמר. הזמן אצל הלקוח: ${fmtDur(o.timer_minutes)}. חסרים סכום ותשלום – השלם בעבודה.`; }
    if (/כמה זמן/.test(t) && S.settings.timer) { const o = await toolTimer({ action: 'status' }); return `הטיימר רץ ${fmtDur(o.minutes)} (מ-${o.since}).`; }
    return null;
  } finally { if (AG.cur && AG.cur.length) AG.journal.push(AG.cur); AG.cur = null; render(); }
}

// ---------- תצוגה ----------
const agFmt = s => esc(s).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/\n/g, '<br>');
function agPush(kind, text) { AG.ui.push({ kind, text }); agPaint(); }
function agPaint() {
  const box = $('#ag-msgs'); if (!box) return;
  box.innerHTML = (AG.ui.length ? AG.ui : [{ kind: 'bot', text: 'היי! כתוב או הקלט מה לעשות, ואני אבצע באפליקציה.\nלמשל: "הגעתי לכהן", "סיימתי קניות באקה, שילמתי 230 בביט", "קבע לי מחר ב-10 תיקון ברז אצל לוי".\nאפשר גם להקליט את כל היום בהודעה אחת: "קמתי ב-7:15, יצאתי לתפילה ב-8, חזרתי ב-10, תרמתי 20 שקל לצדקה… אחרי 10 דקות הייתי אצל לוי, הייתי שעה, גביתי 450, החלקים עלו 80" – ואני ארשום הכל ואעשה חשבון.' }])
    .map(m => m.kind === 'act' ? `<div class="ag-act">${ic('check', 'sm')}${esc(m.text)}</div>` : `<div class="ag-m ${m.kind}">${agFmt(m.text)}</div>`).join('') + (AG.busy ? '<div class="ag-m bot ag-typing"><i></i><i></i><i></i></div>' : '');
  box.scrollTop = box.scrollHeight;
}

const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
function agMic(on) {
  const b = $('#ag-mic'); if (!b) return;
  if (!SR) return toast('ההקלטה לא נתמכת כאן – השתמש במיקרופון שבמקלדת', 'alert');
  // הקלטה ארוכה: ממשיכה גם אחרי הפסקות עד שלוחצים שוב על המיקרופון, ואז נשלחת
  if (AG.rec) { AG.recOn = false; AG.rec.stop(); return; }
  const input = $('#ag-in'), before = input.value.trim();
  let done = '', quick = 0;   // טקסט סופי מהקטעים הקודמים (הדפדפן עוצר אחרי שקט, ואנחנו ממשיכים)
  AG.recOn = true; b.classList.add('rec');
  const startOne = () => {
    const rec = new SR(); AG.rec = rec;
    rec.lang = 'he-IL'; rec.interimResults = true; rec.continuous = true;
    let fin = ''; const t0 = Date.now();
    rec.onresult = e => { let interim = ''; fin = ''; for (const r of e.results) { if (r.isFinal) fin += r[0].transcript + ' '; else interim += r[0].transcript; } input.value = [before, done, fin + interim].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim(); };
    rec.onerror = e => { if (e.error === 'not-allowed' || e.error === 'service-not-allowed') { AG.recOn = false; toast('צריך לאשר גישה למיקרופון', 'alert'); } };
    rec.onend = () => {
      done = [done, fin].filter(Boolean).join(' ').trim();
      quick = Date.now() - t0 < 1500 && !fin ? quick + 1 : 0;   // הדפדפן נסגר מיד שוב ושוב – מפסיקים
      if (quick >= 3) AG.recOn = false;
      if (AG.recOn) { try { startOne(); return; } catch (_) { AG.recOn = false; } }
      AG.rec = null; b.classList.remove('rec');
      if (input.value.trim() && input.value.trim() !== before) agSend();
    };
    rec.start();
  };
  try { startOne(); toast('מקליט… לחץ שוב על המיקרופון כשסיימת', 'mic'); } catch (_) { AG.rec = null; AG.recOn = false; b.classList.remove('rec'); }
}

async function agSend() {
  const input = $('#ag-in'); if (!input || AG.busy) return;
  const text = input.value.trim(); if (!text) return;
  input.value = ''; AG.busy = true; agPush('me', text);
  try {
    if (S.settings.aiKey && navigator.onLine !== false) {
      try { await agentTurn(text); }
      catch (e) {
        if (e.status === 401) { agPush('bot', 'מפתח ה-API לא תקין. פתח את ההגדרות (⚙) והזן מפתח חדש.'); }
        else if (e.status) agPush('bot', 'שגיאה: ' + e.message);
        else { const r = await localAgent(text); agPush('bot', r || 'אין חיבור לאינטרנט, ובלי חיבור אני מבין רק פקודות פשוטות (התחלתי, סיימתי קניות, הגעתי ל…).'); }
      }
    } else {
      const r = await localAgent(text);
      agPush('bot', r || (S.settings.aiKey ? 'אין חיבור לאינטרנט, ובלי חיבור אני מבין רק פקודות פשוטות (התחלתי, סיימתי קניות, הגעתי ל…).' : 'כדי שאבין כל משפט ואעשה חשבונות – הוסף מפתח Claude בהגדרות (⚙). בינתיים אני מבין פקודות פשוטות: "התחלתי לעבודה", "יצאתי לקניות", "סיימתי קניות", "הגעתי לכהן", "סיימתי".'));
    }
  } finally { AG.busy = false; agPaint(); }
}

function agSettings() {
  const st = S.settings;
  sheet(`<h2>הגדרות הסוכן</h2><form id="agf" class="form"><div class="fgroup">
    <label class="field"><span>מפתח API של Claude</span><input name="key" type="password" autocomplete="off" value="${esc(st.aiKey || '')}" placeholder="sk-ant-…" dir="ltr"></label>
    <label class="field"><span>מודל</span><input name="model" value="${esc(st.aiModel || 'claude-sonnet-5-5')}" dir="ltr"></label></div>
    <p class="small muted" style="padding:0 6px">המפתח נשמר רק בטלפון הזה (לא נכלל בגיבוי). כשמדברים עם הסוכן, ההודעה והנתונים שהוא צריך (לקוחות, עבודות, יומן) נשלחים ל-Claude לעיבוד. את המפתח מקבלים ב-console.anthropic.com.</p>
    <div class="btn-row"><button class="btn primary" style="flex:2">שמור</button><button type="button" class="btn" id="agclear">נקה שיחה</button></div></form>`, d => {
    $('#agf', d).onsubmit = async e => { e.preventDefault(); const E = e.target.elements; st.aiKey = E.key.value.trim(); st.aiModel = E.model.value.trim() || 'claude-sonnet-5-5'; await saveSettings(); closeSheet(); toast('נשמר'); agOpen(); };
    $('#agclear', d).onclick = () => { AG.msgs = []; AG.ui = []; closeSheet(); agOpen(); };
  });
}

function agOpen() {
  let d = $('#agent');
  if (!d) { d = document.createElement('dialog'); d.id = 'agent'; document.body.appendChild(d); d.addEventListener('click', e => { if (e.target === d) d.close(); }); }
  d.innerHTML = `<div class="sheet ag"><div class="grab"></div>
    <div class="ag-head"><button class="link-btn" id="ag-set" aria-label="הגדרות">${ic('sliders', 'sm')}</button><h2>הסוכן שלי <span class="small muted">v${APP_VERSION}</span></h2><button class="link-btn" id="ag-x" aria-label="סגור">${ic('x', 'sm')}</button></div>
    <div id="ag-msgs" class="ag-msgs"></div>
    <div class="ag-chips">${['התחלתי לעבודה', 'יצאתי לקניות', 'סיימתי קניות', 'הגעתי ללקוח', 'סיימתי אצל הלקוח', 'כמה נשאר לי נטו היום?', 'סיכום השבוע', 'מה ביומן מחר?', 'מי חייב לי כסף?', 'סיכום החודש'].map(x => `<button type="button">${x}</button>`).join('')}</div>
    <form id="ag-f" class="ag-bar"><button type="button" class="round ag-mic" id="ag-mic" aria-label="הקלטה">${ic('mic')}</button>
      <textarea id="ag-in" rows="1" placeholder="כתוב או הקלט…" enterkeyhint="send"></textarea>
      <button class="round brand" aria-label="שלח">${ic('send')}</button></form></div>`;
  if (!d.open) d.showModal();
  agPaint();
  $('#ag-x', d).onclick = () => d.close();
  $('#ag-set', d).onclick = () => { d.close(); agSettings(); };
  $('#ag-f', d).onsubmit = e => { e.preventDefault(); agSend(); };
  $('#ag-mic', d).onclick = () => agMic();
  const ta = $('#ag-in', d);
  ta.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); agSend(); } });
  ta.addEventListener('input', () => { ta.style.height = 'auto'; ta.style.height = Math.min(120, ta.scrollHeight) + 'px'; });
  $('.ag-chips', d).onclick = e => { const b = e.target.closest('button'); if (b) { ta.value = b.textContent; agSend(); } };
  if (!SR) $('#ag-mic', d).style.opacity = '.45';
  setTimeout(() => ta.focus(), 250);
}

// כפתור צף
(function mountAgentFab() {
  const b = document.createElement('button');
  b.className = 'ag-fab'; b.setAttribute('aria-label', 'הסוכן שלי'); b.innerHTML = ic('spark');
  b.onclick = agOpen;
  document.body.appendChild(b);
})();
