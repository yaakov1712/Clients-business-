'use strict';

/* =========================================================
   views-day.js – סדר יום: קמתי, יצאתי לעבודה, תפילות, סיום יום, וסיכום זמנים
   המידע נשמר בתוך רשומת "יום עבודה" (workdays): wake, start, end, prayers[]
   ========================================================= */

const PRAYERS = ['שחרית', 'מנחה', 'ערבית'];
const hmOk = t => { const m = /^(\d{1,2})[:.](\d{2})$/.exec(String(t || '').trim()); return m && +m[1] < 24 && +m[2] < 60 ? `${pad(+m[1])}:${m[2]}` : ''; };

// פעולה אחת על יום: משמש את המסך, את הסוכן, ואת קישורי הקיצור (#log?a=...)
async function dayLog(action, o = {}, saver = save) {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(o.date || '') ? o.date : today();
  const ex = S.workdays.find(w => w.date === date);
  const w = ex ? { ...ex, prayers: (ex.prayers || []).map(p => ({ ...p })) } : { id: uid(), date, start: '', end: '', minutes: 0, note: '', off: false, prayers: [] };
  const t = hmOk(o.time) || nowHM();
  const kind = PRAYERS.includes(o.kind) ? o.kind : (/שחר/.test(o.kind || '') ? 'שחרית' : /ערב|מעריב/.test(o.kind || '') ? 'ערבית' : 'מנחה');
  const open = w.prayers.filter(p => p.start && !p.end).pop();
  if (action === 'wake') w.wake = t;
  else if (action === 'leave') w.start = t;
  else if (action === 'end') { w.end = t; if (open) open.end = t; }
  else if (action === 'pstart') {
    if (open) return { error: `כבר רשומה ${open.kind} שהתחילה ב-${open.start}. סיים אותה קודם.` };
    w.prayers.push({ id: uid(), kind, start: t, end: '' });
  } else if (action === 'pend') {
    if (!open) return { error: 'אין תפילה פתוחה לסיום.' };
    open.end = t;
  } else if (action === 'padd') {
    const mins = Math.round(num(o.minutes));
    let s = hmOk(o.start), e = hmOk(o.end);
    if (!s && !e && mins) { e = t; s = min2hm(((hm2min(e) - mins) % 1440 + 1440) % 1440); }
    else if (s && !e && mins) e = min2hm((hm2min(s) + mins) % 1440);
    if (!s || !e) return { error: 'חסרות שעות (התחלה וסיום) או משך בדקות.' };
    w.prayers.push({ id: uid(), kind, start: s, end: e });
  } else if (action !== 'get') return { error: 'פעולה לא מוכרת' };
  if (action !== 'get') { w.imported = false; await saver('workdays', w); }
  const st = dayStats(date);
  return { ok: true, ...daySummary(date) };
}

// סיכום יום מלא (שעות + כסף) – משמש את המסך ואת הסוכן
function daySummary(date) {
  const st = dayStats(date), c = st.cash;
  return { date, wake: st.wake, left_for_work: st.start, end: st.end, work_total_min: st.total, at_clients_min: st.work, in_stores_min: st.travel, on_the_road_min: st.road,
    prayer_min: st.prayerMin, prayer_during_work_min: st.prayerIn, net_work_min: st.net, awake_min: st.awake,
    prayers: st.prayers.map(p => ({ kind: p.kind, start: p.start, end: p.end || undefined })), open_prayer: st.prayers.filter(p => p.start && !p.end).map(p => p.kind)[0],
    clients: st.jobs.map(j => { const cl = clientById(j.clientId); return { client: cl && cl.name, start: j.tStart || undefined, end: j.tEnd || undefined, minutes: durOf(j) || undefined, price: num(j.price) || undefined, parts: num(j.materials) + num(j.extra) || undefined, net: j.status === 'closed' ? profitOf(j) : undefined, status: j.status }; }),
    stores: st.trips.map(p => ({ store: p.store, amount: num(p.amount) || undefined, items: p.note || undefined, from: p.leave || undefined, to: p.back || undefined })),
    money: { charged: c.revenue, parts: c.parts, net_from_jobs: c.profit, collected_today: c.collected, store_purchases: c.purchases, other_business_expenses: c.otherBizOut, donations: c.donations,
      donation_list: c.gifts.map(m => ({ amount: num(m.amount), to: m.note || undefined, time: m.time || undefined })) } };
}

// סיכום שבוע (ראשון עד שבת) – שעות וכסף לכל יום
function weekSummary(date) {
  const ws = weekStart(date || today());
  const days = Array.from({ length: 7 }, (_, i) => dayStats(addDays(ws, i)));
  const t = k => sum(days, d => d[k]), tc = k => sum(days, d => d.cash[k]);
  return { from: ws, to: addDays(ws, 6), work_days: days.filter(d => d.total > 0).length, work_total_min: t('total'), net_work_min: t('net'), at_clients_min: t('work'), in_stores_min: t('travel'), on_the_road_min: t('road'), prayer_during_work_min: t('prayerIn'),
    charged: tc('revenue'), parts: tc('parts'), net_from_jobs: tc('profit'), collected: tc('collected'), store_purchases: tc('purchases'), other_business_expenses: tc('otherBizOut'), donations: tc('donations'),
    by_day: days.filter(d => d.total || d.cash.revenue || d.cash.donations).map(d => ({ date: d.date, day: DAYS[dow(d.date)], from: d.start || undefined, to: d.end || undefined, total_min: d.total, clients_min: d.work, stores_min: d.travel, road_min: d.road, net_from_jobs: d.profit })) };
}

// ---------- כרטיס בבית ----------
function dayCard() {
  const t = today(), st = dayStats(t), open = st.prayers.filter(p => p.start && !p.end).pop();
  let btn;
  if (open) btn = ['pend', `סיימתי ${open.kind}`];
  else if (!st.wake && !st.start) btn = ['wake', 'קמתי'];
  else if (!st.start) btn = ['leave', 'יצאתי לעבודה'];
  else if (!st.end) btn = ['pstart', 'התחלתי תפילה'];
  else btn = null;
  const chips = [st.wake && `קמתי ${st.wake}`, st.start && `יצאתי ${st.start}`, st.prayerMin && `תפילה ${fmtDur(st.prayerMin)}`, st.end && `סיימתי ${st.end}`].filter(Boolean);
  return `<div class="card"><div class="card-title"><span>סדר יום</span><a class="small" href="#day">הכל ${ic('left', 'sm')}</a></div>
    ${chips.length ? `<div class="small muted" style="margin:-2px 0 10px">${chips.join(' · ')}</div>` : ''}
    <div class="btn-row">${btn ? `<button class="btn primary" data-dl="${btn[0]}">${ic('clock', 'sm')}${btn[1]}</button>` : ''}<a class="btn" href="#day">פתח את היום</a></div></div>`;
}
document.addEventListener('click', async e => {
  const b = e.target.closest('[data-dl]'); if (!b) return;
  const a = b.dataset.dl, kind = b.dataset.kind;
  if (a === 'pstart' && !kind) { e.preventDefault(); return prayerSheet(); }
  const r = await dayLog(a, { kind });
  if (r.error) toast(r.error, 'alert'); else toast('נרשם ' + nowHM(), 'clock');
  render();
});
function prayerSheet() {
  sheet(`<h2>איזו תפילה?</h2><div class="btn-row" style="flex-direction:column;gap:10px;margin-top:12px">${PRAYERS.map(k => `<button class="btn" data-pk="${k}">${k}</button>`).join('')}</div>`, d => {
    $$('[data-pk]', d).forEach(b => b.onclick = async () => { const r = await dayLog('pstart', { kind: b.dataset.pk }); closeSheet(); if (r.error) toast(r.error, 'alert'); else toast(`${b.dataset.pk} התחילה`, 'clock'); render(); });
  });
}

// ---------- המסך ----------
routes.day = (_, p) => {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(p.get('d') || '') ? p.get('d') : today();
  const isToday = date === today();
  const st = dayStats(date);
  const open = st.prayers.filter(p => p.start && !p.end).pop();
  const ev = [];
  if (st.wake) ev.push({ t: st.wake, icon: 'clock', title: 'קמתי', cls: 'b6' });
  if (st.wd && st.wd.start) ev.push({ t: st.wd.start, icon: 'right', title: 'יצאתי לעבודה', cls: 'b2' });
  for (const j of st.jobs) if (j.tStart) { const c = clientById(j.clientId); ev.push({ t: j.tStart, icon: 'checkc', title: 'אצל ' + (c ? c.name : 'לקוח'), sub: j.tEnd ? `עד ${j.tEnd} · ${fmtDur(durOf(j))}` : '', cls: 'b3', href: '#job/' + j.id }); }
  for (const x of st.trips) if (x.leave) ev.push({ t: x.leave, icon: 'cart', title: 'קניות' + (x.store ? ' · ' + x.store : ''), sub: x.back ? `חזרתי ${x.back} · ${fmtDur(tripMin(x))}` : '', cls: 'b4' });
  for (const pr of st.prayers) ev.push({ t: pr.start, icon: 'user', title: pr.kind, sub: pr.end ? `עד ${pr.end} · ${fmtDur(spanMin(pr.start, pr.end))}` : 'רצה עכשיו', cls: 'b1' });
  for (const m of st.cash.gifts) if (m.time) ev.push({ t: m.time, icon: 'heart', title: `צדקה ${money(num(m.amount))}${m.note ? ' · ' + m.note : ''}`, cls: 'b6' });
  if (st.wd && st.wd.end) ev.push({ t: st.wd.end, icon: 'check', title: 'סיימתי את היום', cls: 'b5' });
  ev.sort((a, b) => hm2min(a.t) - hm2min(b.t));
  const big = (a, label, done, kind) => `<button class="btn ${done ? '' : 'primary'}" data-dl="${a}"${kind ? ` data-kind="${kind}"` : ''} style="min-height:56px">${ic('clock', 'sm')}${label}${done ? ` · ${done}` : ''}</button>`;
  app(`
    <div class="topnav">${backBtn('#more', 'עוד')}<div class="title">סדר יום</div><button class="link-btn" id="dedit">${ic('edit', 'sm')}עריכה</button></div>
    <div class="head" style="align-items:center"><a class="round" href="#day?d=${addDays(date, 1)}" aria-label="יום הבא">${ic('right')}</a><div style="text-align:center"><b>${fmtLong(date)}</b><div class="sub">${hebDate(date)}</div></div><a class="round" href="#day?d=${addDays(date, -1)}" aria-label="יום קודם">${ic('left')}</a></div>
    ${isToday ? `<div class="card"><div class="btn-row" style="flex-wrap:wrap;gap:10px">
      ${big('wake', 'קמתי', st.wake)}${big('leave', 'יצאתי לעבודה', st.start)}
      ${open ? big('pend', 'סיימתי ' + open.kind, '') : `<button class="btn" data-dl="pstart" style="min-height:56px">${ic('clock', 'sm')}התחלתי תפילה</button>`}
      ${big('end', 'סיימתי את היום', st.end)}</div>
      <p class="small muted" style="margin:10px 4px 0">לחיצה חוזרת על כפתור מעדכנת לשעה הנוכחית. לתיקון שעה לפי מה שקרה בפועל לחץ "עריכה". "הגעתי ללקוח" ו"יצאתי לקניות" נמצאים במסך הראשי, והסוכן ✨ מבין גם אותם בהקלטה.</p></div>` : ''}
    <div class="tiles three">${kpiTile('זמן עבודה', st.total ? fmtDur(st.total) : '—')}${kpiTile('מזה תפילה', st.prayerIn ? fmtDur(st.prayerIn) : '—', '', st.prayerMin > st.prayerIn ? `עוד ${fmtDur(st.prayerMin - st.prayerIn)} לפני העבודה` : '')}${kpiTile('נטו בלי תפילה', st.total ? fmtDur(st.net) : '—', 'good')}</div>
    <div class="tiles three" style="margin-top:8px">${kpiTile('אצל לקוחות', st.work ? fmtDur(st.work) : '—')}${kpiTile('בחנויות', st.travel ? fmtDur(st.travel) : '—')}${kpiTile('בדרכים', st.road ? fmtDur(st.road) : '—', '', 'נסיעות והמתנות')}</div>
    ${moneyCard(st)}
    ${weekCard(date)}
    ${ev.length ? `<div class="card flush"><div class="card-title"><span>מה היה היום</span></div><ul class="list">${ev.map(x => `<li><${x.href ? `a class="row" href="${x.href}"` : 'div class="row"'}><span class="qi ${x.cls}" style="width:38px;height:38px">${ic(x.icon)}</span><div class="main"><div class="t"><span class="nm">${esc(x.title)}</span></div>${x.sub ? `<div class="d">${esc(x.sub)}</div>` : ''}</div><div class="end"><div class="a num">${x.t}</div></div></${x.href ? 'a' : 'div'}></li>`).join('')}</ul></div>`
      : emptyState('clock', 'עוד אין רישומים ליום הזה', isToday ? 'לחץ "קמתי" כדי להתחיל.' : '')}`);
  $('#dedit').onclick = () => dayEditSheet(date);
};

function moneyCard(st) {
  const c = st.cash;
  if (!c.revenue && !c.purchases && !c.donations && !c.otherBizOut && !c.collected) return '';
  const row = (l, v, cls = '') => v ? `<tr${cls ? ` class="${cls}"` : ''}><td>${l}</td><td class="num">${money(v)}</td></tr>` : '';
  const giftsTxt = c.gifts.map(m => money(num(m.amount)) + (m.note ? ' ל' + esc(m.note.replace(/^ל/, '')) : '')).join(', ');
  return `<div class="card"><div class="card-title"><span>כסף היום</span></div><table class="ptable">
    ${row('גביתי מלקוחות (מחיר העבודות)', c.revenue)}${row('חלקים והוצאות לעבודות', c.parts)}
    <tr class="total"><td>נשאר נטו מהעבודות</td><td class="num">${money(c.profit)}</td></tr>
    ${row('התקבל בפועל היום', c.collected, 'sub')}${row('קניות בחנויות', c.purchases, 'sub')}${row('הוצאות עסק אחרות', c.otherBizOut, 'sub')}
    ${c.donations ? `<tr class="sub"><td>צדקה${giftsTxt ? ' · ' + giftsTxt : ''}</td><td class="num">${money(c.donations)}</td></tr>` : ''}</table></div>`;
}

function weekCard(date) {
  const w = weekSummary(date);
  if (!w.work_total_min && !w.charged) return '';
  return `<div class="card"><div class="card-title"><span>השבוע (${fmtDM(w.from)}–${fmtDM(w.to)})</span><a class="small" href="#hours?u=week">שעות ${ic('left', 'sm')}</a></div>
    <div class="tiles three">${kpiTile('שעות עבודה', fmtDur(w.work_total_min), '', w.work_days === 1 ? 'יום אחד' : `${w.work_days} ימים`)}${kpiTile('נטו מעבודות', money(w.net_from_jobs), 'good')}${kpiTile('בדרכים', w.on_the_road_min ? fmtDur(w.on_the_road_min) : '—')}</div>
    <div class="small muted" style="margin-top:8px">אצל לקוחות ${fmtDur(w.at_clients_min)} · בחנויות ${fmtDur(w.in_stores_min)}${w.donations ? ` · צדקה ${money(w.donations)}` : ''}</div>
    ${w.by_day.length > 1 ? `<table class="ptable" style="margin-top:6px">${w.by_day.map(d => `<tr data-go="#day?d=${d.date}" style="cursor:pointer"><td>${DAYS_S[dow(d.date)]} ${fmtDM(d.date)}</td><td class="num">${d.total_min ? fmtDur(d.total_min) : '—'}</td><td class="num">${d.net_from_jobs ? money(d.net_from_jobs) : '—'}</td></tr>`).join('')}</table>` : ''}</div>`;
}
document.addEventListener('click', e => { const r = e.target.closest('[data-go]'); if (r) go(r.dataset.go); });

function dayEditSheet(date) {
  const ex = S.workdays.find(w => w.date === date);
  const w = ex ? { ...ex } : { id: uid(), date, start: '', end: '', minutes: 0, note: '', off: false };
  let pr = ((ex && ex.prayers) || []).map(p => ({ ...p }));
  const rows = () => pr.map((p, i) => `<div class="field-row" data-i="${i}" style="align-items:end"><label class="field"><span>תפילה</span><select name="k${i}">${PRAYERS.map(k => `<option${k === p.kind ? ' selected' : ''}>${k}</option>`).join('')}</select></label><label class="field"><span>מ-</span><input type="time" name="s${i}" value="${p.start || ''}"></label><label class="field"><span>עד</span><input type="time" name="e${i}" value="${p.end || ''}"></label><button type="button" class="link-btn" data-del="${i}" aria-label="מחק">${ic('trash', 'sm')}</button></div>`).join('');
  const draw = d => { $('#prs', d).innerHTML = rows(); $$('[data-del]', d).forEach(b => b.onclick = () => { collect(d); pr.splice(+b.dataset.del, 1); draw(d); }); };
  const collect = d => { const E = $('#def', d).elements; pr = pr.map((p, i) => ({ ...p, kind: E['k' + i].value, start: E['s' + i].value, end: E['e' + i].value })); };
  sheet(`<h2>${fmtLong(date)}</h2>
    <form id="def" class="form" style="margin-top:12px"><div class="fgroup">
      <div class="field-row"><label class="field"><span>קמתי</span><input type="time" name="wake" value="${w.wake || ''}"></label><label class="field"><span>יצאתי לעבודה</span><input type="time" name="start" value="${w.start || ''}"></label><label class="field"><span>סיימתי יום</span><input type="time" name="end" value="${w.end || ''}"></label></div>
      <div class="section-label" style="margin-top:6px">תפילות</div><div id="prs"></div>
      <button type="button" class="btn" id="padd" style="margin-top:8px">${ic('plus', 'sm')}הוסף תפילה</button></div>
      <button class="btn primary block" style="margin-top:12px">שמור</button></form>`, d => {
    draw(d);
    $('#padd', d).onclick = () => { collect(d); pr.push({ id: uid(), kind: 'מנחה', start: '', end: '' }); draw(d); };
    $('#def', d).onsubmit = async e => {
      e.preventDefault(); collect(d); const E = e.target.elements;
      const rec = { ...w, wake: E.wake.value, start: E.start.value, end: E.end.value, prayers: pr.filter(p => p.start), imported: false };
      await save('workdays', rec); closeSheet(); toast('נשמר'); render();
    };
  });
}

// ---------- קיצור: #log?a=wake|leave|end|pstart|pend&k=מנחה&t=HH:MM ----------
routes.log = (_, p) => {
  (async () => {
    const a = p.get('a'), r = await dayLog(a, { kind: p.get('k') || '', time: p.get('t') || '' });
    history.replaceState(null, '', '#day');
    render(); toast(r.error || 'נרשם ' + nowHM(), r.error ? 'alert' : 'clock');
  })();
};
