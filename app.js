'use strict';

// ===== أدوات عامة =====
const KEY = 'debt-app-v1';
const TYPES = { court: 'تنفيذ قضائي', fines: 'مخالفات', bills: 'فواتير', installments: 'أقساط', other: 'أخرى' };
const r2 = x => Math.round((+x || 0) * 100) / 100;
const sum = arr => r2(arr.reduce((t, x) => t + x, 0));
const nf = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const money = x => nf.format(r2(x)) + ' ر.س';
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const $ = (s, el = document) => el.querySelector(s);
const todayStr = () => new Date().toLocaleDateString('en-CA'); // YYYY-MM-DD بالتوقيت المحلي
const ymOf = (y, m) => `${y}-${String(m + 1).padStart(2, '0')}`;
const monthFmt = new Intl.DateTimeFormat('ar-u-nu-latn', { year: 'numeric', month: 'long' });
const monthShortFmt = new Intl.DateTimeFormat('ar-u-nu-latn', { month: 'short' });
const monthName = ym => { const [y, m] = ym.split('-').map(Number); return monthFmt.format(new Date(y, m - 1, 1)); };

// يقبل الأرقام العربية (٠-٩) وفواصلها لأن لوحة مفاتيح الجوال العربية تكتبها
const toDigits = v => String(v ?? '').replace(/[٠-٩]/g, c => c.charCodeAt(0) - 0x660).replace(/[۰-۹]/g, c => c.charCodeAt(0) - 0x6F0);
function num(v) {
  const s = toDigits(v).replace(/٫/g, '.').replace(/[,٬\s]/g, '');
  const n = parseFloat(s);
  return Number.isFinite(n) && n > 0 ? r2(n) : 0;
}
const pct = v => Math.min(100, num(v));

// ===== البيانات =====
const blank = () => ({ settings: { salary: 0, garnishPct: 0, living: 0 }, debts: [], payments: [] });

// يُستخدم للتحميل وللاستيراد: يرفض الملف غير الصالح وينظّف كل الحقول
function normalize(d) {
  if (!d || typeof d !== 'object' || !Array.isArray(d.debts) || !Array.isArray(d.payments)) throw new Error('ملف غير صالح');
  const s = d.settings || {};
  const str = v => (v == null ? '' : String(v));
  return {
    settings: { salary: num(s.salary), garnishPct: pct(s.garnishPct), living: num(s.living) },
    debts: d.debts.map(x => ({
      id: str(x.id) || uid(), name: str(x.name), type: TYPES[x.type] ? x.type : 'other',
      original: num(x.original), remaining: num(x.remaining),
      priority: Math.min(5, Math.max(1, parseInt(x.priority, 10) || 3)),
      method: x.method === 'manual' ? 'manual' : 'auto', monthly: num(x.monthly),
      due: str(x.due), notes: str(x.notes), garnished: !!x.garnished,
      installments: (Array.isArray(x.installments) ? x.installments : []).map(i => ({
        id: str(i.id) || uid(), date: str(i.date), amount: num(i.amount), paymentId: i.paymentId ? str(i.paymentId) : null
      })),
      violations: (Array.isArray(x.violations) ? x.violations : []).map(v => ({
        id: str(v.id) || uid(), no: str(v.no), date: str(v.date), amount: num(v.amount),
        extension: !!v.extension, paymentId: v.paymentId ? str(v.paymentId) : null, discount: num(v.discount)
      }))
    })),
    payments: d.payments.map(p => ({
      id: str(p.id) || uid(), debtId: str(p.debtId), debtName: str(p.debtName), date: str(p.date),
      amount: num(p.amount), installmentId: p.installmentId ? str(p.installmentId) : null
    }))
  };
}

function load() {
  const raw = localStorage.getItem(KEY);
  if (!raw) return blank();
  try { return normalize(JSON.parse(raw)); }
  catch { localStorage.setItem(KEY + '-corrupt-' + Date.now(), raw); return blank(); } // لا نمسح بيانات تالفة بدون نسخة
}
let state = load();
const save = () => localStorage.setItem(KEY, JSON.stringify(state));
const debtById = id => state.debts.find(d => d.id === id);

// ===== الحسابات =====
function budget(s) {
  const garnish = r2(s.salary * s.garnishPct / 100);
  const net = r2(s.salary - garnish);
  return { garnish, net, forDebts: r2(net - s.living) };
}

function stats(st = state) {
  const b = budget(st.settings);
  const total = sum(st.debts.map(d => d.original));
  const remaining = sum(st.debts.map(d => d.remaining));
  const paid = r2(Math.max(0, total - remaining));
  const commitments = sum(st.debts.filter(d => d.remaining > 0 && d.method === 'manual').map(d => d.monthly));
  return { ...b, total, remaining, paid, ratio: total > 0 ? Math.min(1, paid / total) : 0,
    commitments, afterCommit: r2(b.forDebts - commitments), over: commitments > b.forDebts };
}

// الأولوية (1 أولًا) ثم أقرب تاريخ استحقاق؛ بدون تاريخ = آخرًا
const sortDebts = debts => [...debts].sort((a, b) => a.priority - b.priority || (a.due || '9999').localeCompare(b.due || '9999'));

/* خطة كرة الثلج: الميزانية الشهرية ثابتة = الحجز (إن وُجدت ديون تلقائية) + الأقساط اليدوية + الإضافي.
   كل شهر: الحجز يذهب للديون التلقائية بالترتيب، ثم كل دين يدوي يأخذ مبلغه،
   وأي مبلغ تحرّر (من دين انتهى) يذهب للدين التالي في الترتيب. */
function simulate(debts, settings, { extra = 0, lump = 0, useSurplus = false } = {}, start = new Date()) {
  const list = sortDebts(debts).filter(d => d.remaining > 0)
    .map(d => ({ id: d.id, name: d.name, method: d.method, monthly: d.method === 'manual' ? d.monthly : 0, bal: d.remaining, end: null }));
  const { garnish, forDebts } = budget(settings);
  const manualSum = sum(list.map(d => d.monthly));
  const hasAuto = list.some(d => d.method === 'auto');
  const surplus = useSurplus ? Math.max(0, r2(forDebts - manualSum)) : 0;
  const monthly = r2((hasAuto ? garnish : 0) + manualSum + extra + surplus);
  const rows = [];
  for (let i = 0; i < 600 && list.some(d => d.bal > 0); i++) {
    const dt = new Date(start.getFullYear(), start.getMonth() + i, 1);
    const ym = ymOf(dt.getFullYear(), dt.getMonth());
    const pay = {};
    const give = (d, amt) => {
      const p = r2(Math.min(amt, d.bal));
      if (p <= 0) return 0;
      d.bal = r2(d.bal - p);
      pay[d.id] = r2((pay[d.id] || 0) + p);
      if (d.bal <= 0) d.end = ym;
      return p;
    };
    let g = hasAuto ? garnish : 0;
    for (const d of list) if (d.method === 'auto') g = r2(g - give(d, g));
    for (const d of list) if (d.method === 'manual') give(d, d.monthly);
    let left = r2(monthly + (i === 0 ? lump : 0) - sum(Object.values(pay)));
    for (const d of list) left = r2(left - give(d, left));
    rows.push({ ym, pay, paid: sum(Object.values(pay)), remaining: sum(list.map(d => d.bal)) });
  }
  const done = !list.some(d => d.bal > 0);
  return { list, rows, monthly, done, end: done && rows.length ? rows.at(-1).ym : null, hasAuto, garnish };
}

// ===== السداد والتراجع =====
function payInstallment(debtId, instId) {
  const d = debtById(debtId), i = d && [...d.installments, ...d.violations].find(x => x.id === instId);
  if (!d || !i || i.paymentId) return;
  const disc = d.violations.includes(i) ? discountOf(i) : 0;
  if (r2(Math.min(i.amount - disc, d.remaining - disc)) <= 0) return alert('هذا الدين مسدد بالكامل.');
  if (disc) { // الخصم يُسقط من الدين نفسه، ويُحفظ لاسترجاعه عند التراجع
    i.discount = disc;
    d.original = r2(Math.max(0, d.original - disc));
    d.remaining = r2(d.remaining - disc);
  }
  const applied = r2(Math.min(i.amount - disc, d.remaining));
  const p = { id: uid(), debtId: d.id, debtName: d.name, date: todayStr(), amount: applied, installmentId: i.id };
  d.remaining = r2(d.remaining - applied);
  i.paymentId = p.id;
  state.payments.push(p);
  save(); render();
}

function undoPayment(payId) {
  const p = state.payments.find(x => x.id === payId);
  if (!p) return;
  const d = debtById(p.debtId);
  if (d) {
    d.remaining = r2(d.remaining + p.amount);
    const i = [...d.installments, ...d.violations].find(x => x.paymentId === p.id);
    if (i) i.paymentId = null;
    if (i?.discount) {
      d.original = r2(d.original + i.discount);
      d.remaining = r2(d.remaining + i.discount);
      i.discount = 0;
    }
  }
  state.payments = state.payments.filter(x => x.id !== payId);
  save(); render();
}

// ===== المخالفات المرورية — المادة 75 من نظام المرور =====
// 30 يومًا للاعتراض من تاريخ المخالفة ثم 15 يومًا للسداد (أو مهلة 90 يومًا إن طُلبت)، وبعدها يجوز الحجز
const OBJECTION_DAYS = 30, PAY_DAYS = 15, EXTENSION_DAYS = 90;
// خصم 25% على كل مخالفة تُسدد خلال 45 يومًا من تاريخها
const DISCOUNT = 0.25, DISCOUNT_DAYS = 45;
const addDays = (iso, n) => { const [y, m, d] = iso.split('-').map(Number); return new Date(y, m - 1, d + n).toLocaleDateString('en-CA'); };
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 864e5);
const payDeadline = v => addDays(v.date, OBJECTION_DAYS + (v.extension ? EXTENSION_DAYS : PAY_DAYS));
const isGarnished = v => !v.paymentId && payDeadline(v) < todayStr();
const discountDeadline = v => addDays(v.date, DISCOUNT_DAYS);
const discountOf = v => (!v.paymentId && todayStr() <= discountDeadline(v) ? r2(v.amount * DISCOUNT) : 0);
function violSummary(vs) {
  const open = vs.filter(v => !v.paymentId), g = open.filter(isGarnished);
  return { open: open.length, openSum: sum(open.map(v => v.amount)), garnished: g.length, garnishedSum: sum(g.map(v => v.amount)),
    next: open.filter(v => !isGarnished(v)).map(payDeadline).sort()[0] || null, saving: sum(open.map(discountOf)) };
}
function addViolation(d, v) {
  d.violations.push({ id: uid(), no: v.no, date: v.date, amount: v.amount, extension: false, paymentId: null, discount: 0 });
  d.original = r2(d.original + v.amount);
  d.remaining = r2(d.remaining + v.amount);
}

const hijriFmt = new Intl.DateTimeFormat('en-u-ca-islamic-umalqura-nu-latn', { timeZone: 'UTC', year: 'numeric', month: 'numeric', day: 'numeric' });
function hijriToISO(y, m, d) { // لا يوجد تحويل هجري→ميلادي في المتصفح، فنبحث حول تاريخ تقريبي
  const guess = Date.UTC(622, 6, 16) + ((y - 1) * 354.367 + (m - 1) * 29.53 + d - 1) * 864e5;
  for (let k = -40; k <= 40; k++) {
    const t = new Date(guess + k * 864e5), p = Object.fromEntries(hijriFmt.formatToParts(t).map(x => [x.type, x.value]));
    if (+p.year === y && +p.month === m && +p.day === d) return t.toISOString().slice(0, 10);
  }
  return null;
}
// يقبل: رقم تاريخ Excel، 2026-03-15، 15/03/2026 (يوم/شهر/سنة)، والهجري 1447/09/15
function parseDate(v) {
  const s = toDigits(v).trim();
  if (/^\d+(\.\d+)?$/.test(s)) return +s > 20000 && +s < 80000 ? new Date(Date.UTC(1899, 11, 30) + Math.floor(+s) * 864e5).toISOString().slice(0, 10) : null;
  const m = s.match(/^(\d{1,4})[\/\-.](\d{1,2})[\/\-.](\d{1,4})/);
  if (!m) return null;
  const [y, mo, d] = m[1].length === 4 ? [+m[1], +m[2], +m[3]] : [+m[3], +m[2], +m[1]];
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  if (y >= 1300 && y <= 1600) return hijriToISO(y, mo, d);
  const iso = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  return y >= 1900 && y <= 2200 && new Date(iso).toISOString().slice(0, 10) === iso ? iso : null; // يرفض 31/02
}

// قارئ xlsx بسيط بدون مكتبات: ملف xlsx = zip فيه XML
async function readXlsx(buf) {
  const dv = new DataView(buf), u8 = new Uint8Array(buf);
  let e = u8.length - 22;
  while (e >= 0 && dv.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) throw new Error('الملف ليس بصيغة xlsx. احفظه من Excel بصيغة xlsx أو CSV.');
  const files = {};
  for (let k = 0, p = dv.getUint32(e + 16, true); k < dv.getUint16(e + 10, true); k++) {
    const nl = dv.getUint16(p + 28, true);
    files[new TextDecoder().decode(u8.subarray(p + 46, p + 46 + nl))] = { method: dv.getUint16(p + 10, true), size: dv.getUint32(p + 20, true), off: dv.getUint32(p + 42, true) };
    p += 46 + nl + dv.getUint16(p + 30, true) + dv.getUint16(p + 32, true);
  }
  const xml = async name => {
    const f = files[name];
    if (!f) return null;
    const start = f.off + 30 + dv.getUint16(f.off + 26, true) + dv.getUint16(f.off + 28, true);
    const data = u8.subarray(start, start + f.size);
    const raw = f.method === 0 ? data : await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer();
    return new DOMParser().parseFromString(new TextDecoder().decode(raw), 'application/xml');
  };
  const tags = (el, n) => [...el.getElementsByTagNameNS('*', n)];
  const text = el => tags(el, 't').filter(t => t.parentNode.localName !== 'rPh').map(t => t.textContent).join('');
  const sst = await xml('xl/sharedStrings.xml');
  const strings = sst ? tags(sst, 'si').map(text) : [];
  // shortcut: يقرأ أول ورقة (sheet1) فقط؛ يكفي لملف المخالفات
  const sheetName = files['xl/worksheets/sheet1.xml'] ? 'xl/worksheets/sheet1.xml' : Object.keys(files).find(n => /^xl\/worksheets\/sheet\d+\.xml$/.test(n));
  const sheet = sheetName && await xml(sheetName);
  if (!sheet) throw new Error('لم أجد ورقة بيانات في الملف.');
  const rows = [];
  tags(sheet, 'row').forEach((row, ri) => {
    const out = [];
    tags(row, 'c').forEach((c, ci) => {
      const ref = (c.getAttribute('r') || '').match(/^[A-Z]+/);
      const col = ref ? [...ref[0]].reduce((t, ch) => t * 26 + ch.charCodeAt(0) - 64, 0) - 1 : ci;
      const v = tags(c, 'v')[0]?.textContent ?? '', t = c.getAttribute('t');
      out[col] = t === 's' ? strings[+v] : t === 'inlineStr' ? text(c) : v;
    });
    rows[(+row.getAttribute('r') || ri + 1) - 1] = out;
  });
  return Array.from(rows, r => r || []);
}
// shortcut: لا يدعم الفواصل داخل الخلية؛ يكفي لملف من 3 أعمدة
const parseCSV = t => t.replace(/^\ufeff/, '').split(/\r?\n/).map(l => l.split(/[,;\t]/).map(c => c.replace(/^"|"$/g, '')));

function rowsToViolations(rows) {
  rows = rows.map(r => Array.from(r, c => String(c ?? '').trim()));
  const h = rows.findIndex(r => r.some(c => /رقم|تاريخ|قيمة|مبلغ/.test(c)));
  let col = [0, 1, 2];
  if (h >= 0) {
    const f = re => rows[h].findIndex(c => re.test(c));
    col = [f(/رقم/), f(/تاريخ/), f(/قيمة|مبلغ|غرامة/)];
    if (col.some(i => i < 0)) throw new Error('لازم يكون في الملف أعمدة: رقم المخالفة، تاريخ المخالفة، قيمة المخالفة.');
  }
  const ok = [], bad = [];
  rows.forEach((r, k) => {
    if (k <= h || !r.some(Boolean)) return;
    const v = { no: r[col[0]] || '', date: parseDate(r[col[1]]), amount: num(r[col[2]]) };
    v.date && v.amount > 0 ? ok.push(v) : bad.push(k + 1);
  });
  return { ok, bad };
}

// ===== الرسوم =====
function donut(paid, total) {
  const r = total > 0 ? Math.min(1, paid / total) : 0, C = 2 * Math.PI * 40;
  return `<svg viewBox="0 0 100 100" class="donut" role="img" aria-label="المسدد ${Math.round(r * 100)}٪">
    <circle cx="50" cy="50" r="40" class="track"/>
    <circle cx="50" cy="50" r="40" class="fill" stroke-dasharray="${(r * C).toFixed(2)} ${C.toFixed(2)}" transform="rotate(-90 50 50)"/>
    <text x="50" y="56" text-anchor="middle">${(r * 100).toFixed(1)}%</text></svg>`;
}

function bars(items) { // [{label, title, value}]
  const max = Math.max(0, ...items.map(x => x.value));
  return `<div class="bars">${items.map(x => `<div class="bar" title="${esc(x.title)}: ${money(x.value)}">
    <span style="height:${max ? (x.value / max * 100).toFixed(1) : 0}%"></span><small>${esc(x.label)}</small></div>`).join('')}</div>`;
}

function last12Payments() {
  const now = new Date();
  return Array.from({ length: 12 }, (_, k) => {
    const dt = new Date(now.getFullYear(), now.getMonth() - 11 + k, 1), ym = ymOf(dt.getFullYear(), dt.getMonth());
    return { label: monthShortFmt.format(dt), title: monthName(ym), value: sum(state.payments.filter(p => p.date.startsWith(ym)).map(p => p.amount)) };
  });
}

// ===== العرض =====
const stat = (label, value, cls = '') => `<div class="stat ${cls}"><small>${label}</small><b>${value}</b></div>`;

function renderHome() {
  const s = stats(), sim = simulate(state.debts, state.settings);
  const alerts = [];
  if (s.forDebts < 0) alerts.push('مصاريف المعيشة أكبر من صافي الراتب.');
  if (s.over) alerts.push(`الالتزامات اليدوية (${money(s.commitments)}) أكبر من المتاح للديون (${money(s.forDebts)}) بفارق ${money(s.commitments - s.forDebts)}.`);
  $('#v-home').innerHTML = `
    ${alerts.map(a => `<div class="alert">⚠️ ${a}</div>`).join('')}
    <div class="card hero">
      ${donut(s.paid, s.total)}
      <div class="stats">
        ${stat('إجمالي الديون', money(s.total))}
        ${stat('المسدد', money(s.paid), 'good')}
        ${stat('المتبقي', money(s.remaining), 'bad')}
      </div>
    </div>
    <div class="card">
      <div class="row"><span>نسبة الإنجاز</span><b>${(s.ratio * 100).toFixed(1)}%</b></div>
      <div class="progress"><span style="width:${(s.ratio * 100).toFixed(1)}%"></span></div>
      <div class="row muted"><span>الانتهاء المتوقع</span><b>${state.debts.some(d => d.remaining > 0) ? (sim.end ? monthName(sim.end) : 'غير محدد') : '—'}</b></div>
    </div>
    <div class="card">
      <h2>هذا الشهر</h2>
      <div class="stats">
        ${stat('صافي الراتب', money(s.net))}
        ${stat('الحجز', money(s.garnish))}
        ${stat('المتاح للديون', money(s.forDebts))}
        ${stat('الالتزامات اليدوية', money(s.commitments))}
        ${stat('المتاح بعد الالتزامات', money(s.afterCommit), s.afterCommit < 0 ? 'bad' : 'good')}
      </div>
    </div>
    ${violCard()}
    <div class="card"><h2>السداد الشهري (آخر 12 شهر)</h2>${bars(last12Payments())}</div>`;
}

function violCard() {
  const vs = state.debts.flatMap(d => d.violations);
  if (!vs.length) return '';
  const s = violSummary(vs);
  return `<div class="card"><h2>المخالفات المرورية</h2><div class="stats">
    ${stat('غير مسددة', `${s.open} مخالفة — ${money(s.openSum)}`)}
    ${stat('محجوزة', `${s.garnished} مخالفة — ${money(s.garnishedSum)}`, s.garnished ? 'bad' : 'good')}
    ${stat('أقرب موعد حجز', s.next ? esc(addDays(s.next, 1)) : '—')}
    ${s.saving ? stat('توفّر لو سددت الآن (خصم 25%)', money(s.saving), 'good') : ''}</div></div>`;
}

function renderDebts() {
  const list = sortDebts(state.debts);
  $('#debtList').innerHTML = list.length ? list.map(d => {
    const r = d.original > 0 ? Math.min(1, Math.max(0, (d.original - d.remaining) / d.original)) : 0;
    const unpaid = d.installments.filter(i => !i.paymentId).length, vs = violSummary(d.violations);
    return `<article class="card debt ${d.remaining <= 0 ? 'done' : ''}">
      <div class="row"><h3>${esc(d.name)}</h3><span class="pill p${d.priority}">أولوية ${d.priority}</span></div>
      <div class="tags"><span class="tag">${TYPES[d.type]}</span>
        <span class="tag">${d.method === 'auto' ? 'من حجز الراتب' : 'يدوي ' + money(d.monthly) + ' شهريًا'}</span>
        ${d.garnished || vs.garnished ? '<span class="tag warn">محجوز</span>' : ''}
        ${d.remaining <= 0 ? '<span class="tag ok">مسدد ✓</span>' : ''}</div>
      <div class="row"><span>المتبقي <b>${money(d.remaining)}</b></span><small class="muted">من ${money(d.original)}</small></div>
      <div class="progress"><span style="width:${(r * 100).toFixed(1)}%"></span></div>
      ${d.due ? `<small class="muted">الاستحقاق: ${esc(d.due)}</small>` : ''}
      ${d.notes ? `<p class="notes">${esc(d.notes)}</p>` : ''}
      ${vs.garnished ? `<small class="bad-text">محجوز منها ${vs.garnished} مخالفة بقيمة ${money(vs.garnishedSum)}</small>` : ''}
      <div class="btns">
        ${d.type === 'fines' ? `<button class="btn" data-act="viol" data-id="${esc(d.id)}">المخالفات (${vs.open})</button>` : ''}
        <button class="btn" data-act="inst" data-id="${esc(d.id)}">الأقساط (${unpaid})</button>
        <button class="btn" data-act="edit" data-id="${esc(d.id)}">تعديل</button>
        <button class="btn danger" data-act="del" data-id="${esc(d.id)}">حذف</button>
      </div></article>`;
  }).join('') : '<p class="empty">لا توجد ديون بعد. اضغط "إضافة دين".</p>';
}

function endLabel(d) { return d.end ? monthName(d.end) : 'لن ينتهي بالمبالغ الحالية'; }

function planTables(sim) {
  if (!sim.list.length) return '<p class="empty">لا توجد ديون متبقية 🎉</p>';
  const head = sim.list.map(d => `<th>${esc(d.name)}</th>`).join('');
  return `
    <div class="card"><h2>ترتيب السداد</h2><div class="scroll"><table>
      <thead><tr><th>#</th><th>الدين</th><th>المتبقي</th><th>الدفعة الأساسية</th><th>الانتهاء المتوقع</th></tr></thead>
      <tbody>${sim.list.map((d, k) => {
        const src = debtById(d.id);
        return `<tr><td>${k + 1}</td><td>${esc(d.name)}</td><td>${money(src ? src.remaining : 0)}</td>
          <td>${d.method === 'auto' ? 'من الحجز' : money(d.monthly)}</td><td>${endLabel(d)}</td></tr>`;
      }).join('')}</tbody></table></div></div>
    <div class="card"><h2>جدول شهر بشهر</h2><div class="scroll"><table class="monthly">
      <thead><tr><th>الشهر</th>${head}<th>المجموع</th><th>المتبقي</th></tr></thead>
      <tbody>${sim.rows.map(r => `<tr><td>${monthName(r.ym)}</td>${sim.list.map(d => `<td>${r.pay[d.id] ? nf.format(r.pay[d.id]) : '—'}</td>`).join('')}
        <td><b>${nf.format(r.paid)}</b></td><td>${nf.format(r.remaining)}</td></tr>`).join('')}</tbody></table></div></div>`;
}

function renderPlan() {
  const sim = simulate(state.debts, state.settings);
  const warn = [];
  if (sim.hasAuto && !sim.garnish) warn.push('لديك ديون "تلقائية من الحجز" لكن نسبة الحجز أو الراتب صفر.');
  if (sim.list.length && !sim.done) warn.push('المبالغ الشهرية الحالية لا تكفي لإنهاء كل الديون خلال 50 سنة.');
  $('#v-plan').innerHTML = `
    ${warn.map(w => `<div class="alert">⚠️ ${w}</div>`).join('')}
    <div class="card">
      <p class="muted">الترتيب حسب الأولوية ثم تاريخ الاستحقاق. عند انتهاء أي دين ينتقل مبلغه الشهري تلقائيًا للدين التالي (كرة الثلج).</p>
      <div class="stats">${stat('ميزانية السداد الشهرية', money(sim.monthly))}
        ${stat('عدد الأشهر', sim.done ? sim.rows.length : '—')}
        ${stat('الانتهاء المتوقع', sim.end ? monthName(sim.end) : '—', 'good')}</div>
      <button class="btn" data-act="export-plan-csv">تصدير الجدول CSV</button>
    </div>
    ${planTables(sim)}`;
}

function whatIfValues() {
  const f = $('#whatifForm');
  return {
    settings: { salary: num(f.salary.value), garnishPct: pct(f.garnishPct.value), living: num(f.living.value) },
    opts: { extra: num(f.extra.value), lump: num(f.lump.value), useSurplus: f.useSurplus.checked }
  };
}

function fillWhatIf() {
  const f = $('#whatifForm'), s = state.settings;
  f.salary.value = s.salary || ''; f.garnishPct.value = s.garnishPct || ''; f.living.value = s.living || '';
  f.extra.value = ''; f.lump.value = ''; f.useSurplus.checked = false;
}

function renderWhatIf() {
  const { settings, opts } = whatIfValues();
  const base = simulate(state.debts, state.settings);
  const alt = simulate(state.debts, settings, opts);
  if (!base.list.length) { $('#whatifResult').innerHTML = '<p class="empty">لا توجد ديون متبقية.</p>'; return; }
  const n = s => s.done ? s.rows.length : Infinity;
  const diff = n(base) - n(alt);
  const msg = !alt.done ? 'لن تنتهي الديون بهذه القيم.'
    : !base.done ? `ستنتهي خلال ${alt.rows.length} شهر بدل عدم الانتهاء.`
    : diff > 0 ? `تنتهي أبكر بـ ${diff} شهر 👍` : diff < 0 ? `تتأخر ${-diff} شهر` : 'نفس مدة الخطة الحالية';
  $('#whatifResult').innerHTML = `
    <div class="card">
      <div class="stats">
        ${stat('الخطة الحالية', base.end ? monthName(base.end) : '—')}
        ${stat('السيناريو', alt.end ? monthName(alt.end) : '—', 'good')}
        ${stat('الميزانية الشهرية', `${money(base.monthly)} ← ${money(alt.monthly)}`)}
      </div>
      <p class="result">${msg}</p>
    </div>
    <div class="card"><h2>كل دين</h2><div class="scroll"><table>
      <thead><tr><th>الدين</th><th>الحالي</th><th>السيناريو</th></tr></thead>
      <tbody>${base.list.map(d => `<tr><td>${esc(d.name)}</td><td>${endLabel(d)}</td><td>${endLabel(alt.list.find(x => x.id === d.id))}</td></tr>`).join('')}</tbody>
    </table></div></div>
    ${planTables(alt)}`;
}

function filteredPayments() {
  const debt = $('#logDebt').value, month = $('#logMonth').value;
  return state.payments.filter(p => (!debt || p.debtId === debt) && (!month || p.date.startsWith(month)))
    .sort((a, b) => b.date.localeCompare(a.date));
}

function renderLog() {
  const sel = $('#logDebt'), cur = sel.value;
  const names = new Map(state.payments.map(p => [p.debtId, p.debtName]));
  state.debts.forEach(d => names.set(d.id, d.name));
  sel.innerHTML = '<option value="">كل الديون</option>' + [...names].map(([id, n]) => `<option value="${esc(id)}">${esc(n)}</option>`).join('');
  sel.value = names.has(cur) ? cur : '';
  const list = filteredPayments();
  $('#logList').innerHTML = `<div class="card"><div class="row"><span>${list.length} عملية</span><b>${money(sum(list.map(p => p.amount)))}</b></div></div>` +
    (list.length ? `<div class="card"><table><thead><tr><th>التاريخ</th><th>الدين</th><th>المبلغ</th><th></th></tr></thead><tbody>
      ${list.map(p => `<tr><td>${esc(p.date)}</td><td>${esc(debtById(p.debtId)?.name || p.debtName)}</td><td>${money(p.amount)}</td>
        <td><button class="btn sm" data-act="undo" data-id="${esc(p.id)}">تراجع</button></td></tr>`).join('')}
      </tbody></table></div>` : '<p class="empty">لا توجد مدفوعات.</p>');
}

function renderSettings() {
  const f = $('#settingsForm'), s = state.settings;
  if (!f.contains(document.activeElement)) { // لا نعيد كتابة الحقل أثناء الكتابة
    f.salary.value = s.salary || ''; f.garnishPct.value = s.garnishPct || ''; f.living.value = s.living || '';
  }
  const b = budget(s);
  $('#settingsCalc').innerHTML = `<h2>الحساب التلقائي</h2><div class="stats">
    ${stat('مبلغ الحجز', money(b.garnish))}${stat('الصافي', money(b.net))}${stat('المتاح للديون', money(b.forDebts), b.forDebts < 0 ? 'bad' : 'good')}</div>`;
}

let instDebtId = null;
function renderInst() {
  const d = debtById(instDebtId);
  if (!d) return;
  const list = [...d.installments].sort((a, b) => a.date.localeCompare(b.date));
  $('#instBody').innerHTML = `<h2>أقساط: ${esc(d.name)}</h2>
    <div class="row"><span>المتبقي من الدين</span><b>${money(d.remaining)}</b></div>
    <div class="row"><span>مجموع الأقساط غير المسددة</span><b>${money(sum(list.filter(i => !i.paymentId).map(i => i.amount)))}</b></div>
    ${list.length ? `<table><thead><tr><th>التاريخ</th><th>المبلغ</th><th></th></tr></thead><tbody>
    ${list.map(i => `<tr class="${i.paymentId ? 'paid' : ''}"><td>${esc(i.date)}</td><td>${money(i.amount)}</td><td class="nowrap">
      ${i.paymentId ? `<button class="btn sm" data-act="undo" data-id="${esc(i.paymentId)}">تراجع</button>`
        : `<button class="btn sm primary" data-act="pay" data-id="${esc(i.id)}">تم السداد</button>
           <button class="btn sm danger" data-act="del-inst" data-id="${esc(i.id)}" aria-label="حذف القسط">✕</button>`}
    </td></tr>`).join('')}</tbody></table>` : '<p class="empty">لا توجد أقساط.</p>'}`;
}

function renderViol() {
  const d = debtById(instDebtId);
  if (!d) return;
  const s = violSummary(d.violations), today = todayStr();
  const list = [...d.violations].sort((a, b) => a.date.localeCompare(b.date));
  $('#violBody').innerHTML = `<h2>مخالفات: ${esc(d.name)}</h2>
    <div class="stats">${stat('غير مسددة', `${s.open} — ${money(s.openSum)}`)}
      ${stat('محجوزة', `${s.garnished} — ${money(s.garnishedSum)}`, s.garnished ? 'bad' : 'good')}
      ${s.saving ? stat('توفّر لو سددت الآن', money(s.saving), 'good') : ''}</div>
    ${list.length ? `<div class="scroll"><table><thead><tr><th>الرقم</th><th>التاريخ</th><th>القيمة</th><th>الحالة</th><th></th></tr></thead><tbody>
    ${list.map(v => {
      const dl = payDeadline(v), left = daysBetween(today, dl);
      const disc = discountOf(v);
      const status = v.paymentId ? `<span class="tag ok">مسددة${v.discount ? ' بخصم ' + money(v.discount) : ''}</span>`
        : (left < 0 ? '<span class="tag warn">محجوزة</span>'
          : `<small>${left === 0 ? 'آخر يوم للسداد اليوم' : `يُحجز بعد ${left} يوم`}<br>آخر موعد ${esc(dl)}</small>`)
        + (disc ? `<br><small class="good-text">بعد الخصم ${money(v.amount - disc)}<br>حتى ${esc(discountDeadline(v))}</small>` : '');
      return `<tr class="${v.paymentId ? 'paid' : ''}"><td>${esc(v.no) || '—'}</td><td>${esc(v.date)}</td><td>${money(v.amount)}</td><td>${status}
        ${v.paymentId ? '' : `<label class="mini"><input type="checkbox" data-act="ext-viol" data-id="${esc(v.id)}" ${v.extension ? 'checked' : ''}> مهلة 90 يوم</label>`}</td>
        <td class="nowrap">${v.paymentId ? `<button class="btn sm" data-act="undo" data-id="${esc(v.paymentId)}">تراجع</button>`
          : `<button class="btn sm primary" data-act="pay" data-id="${esc(v.id)}">تم السداد</button>
             <button class="btn sm danger" data-act="del-viol" data-id="${esc(v.id)}" aria-label="حذف المخالفة">✕</button>`}</td></tr>`;
    }).join('')}</tbody></table></div>` : '<p class="empty">لا توجد مخالفات.</p>'}`;
}

let view = 'home';
const TITLES = { home: 'الرئيسية', debts: 'الديون', plan: 'خطة السداد', whatif: 'ماذا لو؟', log: 'سجل المدفوعات', settings: 'الإعدادات' };
function render() {
  ({ home: renderHome, debts: renderDebts, plan: renderPlan, whatif: renderWhatIf, log: renderLog, settings: renderSettings })[view]();
  if ($('#instDialog').open) renderInst();
  if ($('#violDialog').open) renderViol();
}

function show(v) {
  view = v;
  document.querySelectorAll('.view').forEach(el => el.classList.toggle('active', el.id === 'v-' + v));
  document.querySelectorAll('.tabs button').forEach(b => b.classList.toggle('active', b.dataset.view === v));
  $('#title').textContent = TITLES[v];
  if (v === 'whatif') fillWhatIf();
  render();
  window.scrollTo(0, 0);
}

// ===== نموذج الدين =====
const debtForm = $('#debtForm');
debtForm.type.innerHTML = Object.entries(TYPES).map(([k, v]) => `<option value="${k}">${v}</option>`).join('');
const syncMethod = () => { $('#monthlyWrap').hidden = debtForm.method.value !== 'manual'; };
debtForm.method.addEventListener('change', syncMethod);

function openDebt(id) {
  const d = debtById(id) || { id: '', name: '', type: 'other', original: '', remaining: '', priority: 3, method: 'auto', monthly: '', due: '', notes: '', garnished: false };
  $('#debtFormTitle').textContent = id ? 'تعديل دين' : 'إضافة دين';
  for (const k of ['id', 'name', 'type', 'original', 'remaining', 'priority', 'method', 'monthly', 'due', 'notes']) debtForm[k].value = d[k] ?? '';
  debtForm.garnished.checked = d.garnished;
  syncMethod();
  $('#debtDialog').showModal();
}

debtForm.addEventListener('submit', e => {
  if (e.submitter?.value === 'cancel') return;
  const f = debtForm, original = num(f.original.value);
  if (!f.name.value.trim() || (original <= 0 && f.type.value !== 'fines')) { e.preventDefault(); return alert('أدخل الاسم والمبلغ الأصلي.'); }
  const method = f.method.value === 'manual' ? 'manual' : 'auto';
  const data = {
    name: f.name.value.trim(), type: f.type.value, original,
    remaining: f.remaining.value.trim() === '' ? original : num(f.remaining.value),
    priority: +f.priority.value, method, monthly: method === 'manual' ? num(f.monthly.value) : 0,
    due: f.due.value, notes: f.notes.value.trim(), garnished: f.garnished.checked
  };
  const d = debtById(f.id.value);
  if (d) Object.assign(d, data);
  else state.debts.push({ id: uid(), installments: [], violations: [], ...data });
  save(); render();
});

// ===== نموذج الأقساط =====
$('#instForm').addEventListener('submit', e => {
  e.preventDefault();
  const f = e.target, d = debtById(instDebtId), amount = num(f.amount.value);
  if (!d || !f.date.value || amount <= 0) return alert('أدخل التاريخ والمبلغ.');
  if (f.to.value && f.to.value < f.date.value) return alert('"إلى تاريخ" لازم يكون بعد "من تاريخ".');
  const [y, m, day] = f.date.value.split('-').map(Number);
  const [ty, tm] = (f.to.value || f.date.value).split('-').map(Number);
  const count = (ty - y) * 12 + (tm - m) + 1; // قسط لكل شهر من "من" إلى "إلى" شاملًا
  if (count > 120) return alert('الحد الأقصى 120 قسطًا في المرة.');
  let date;
  for (let k = 0; k <= count; k++) {
    const dt = new Date(y, m - 1 + k, 1);
    const last = new Date(dt.getFullYear(), dt.getMonth() + 1, 0).getDate(); // يوم 31 لا يقفز للشهر التالي
    date = `${ymOf(dt.getFullYear(), dt.getMonth())}-${String(Math.min(day, last)).padStart(2, '0')}`;
    if (k < count) d.installments.push({ id: uid(), date, amount, paymentId: null });
  }
  f.date.value = date; // الشهر التالي جاهز لإضافة قسط بمبلغ مختلف
  f.to.value = ''; f.amount.value = '';
  save(); render();
});

// ===== نموذج المخالفات والاستيراد من Excel =====
$('#violForm').addEventListener('submit', e => {
  e.preventDefault();
  const f = e.target, d = debtById(instDebtId), v = { no: f.no.value.trim(), date: f.date.value, amount: num(f.amount.value) };
  if (!d || !v.date || v.amount <= 0) return alert('أدخل تاريخ المخالفة وقيمتها.');
  if (v.no && d.violations.some(x => x.no === v.no)) return alert('رقم المخالفة مسجل مسبقًا.');
  addViolation(d, v);
  f.no.value = ''; f.amount.value = '';
  save(); render();
});

$('#violFile').addEventListener('change', async e => {
  const file = e.target.files[0], d = debtById(instDebtId);
  e.target.value = '';
  if (!file || !d) return;
  try {
    const rows = /\.csv$/i.test(file.name) ? parseCSV(await file.text()) : await readXlsx(await file.arrayBuffer());
    const { ok, bad } = rowsToViolations(rows);
    const seen = new Set(d.violations.map(v => v.no).filter(Boolean));
    let added = 0, dup = 0;
    for (const v of ok) {
      if (v.no && seen.has(v.no)) { dup++; continue; }
      seen.add(v.no); addViolation(d, v); added++;
    }
    save(); render();
    alert(`تمت إضافة ${added} مخالفة.` + (dup ? `\nتم تجاهل ${dup} مخالفة مسجلة مسبقًا.` : '') + (bad.length ? `\nأسطر لم تُقرأ (تاريخ أو قيمة غير صحيحة): ${bad.join('، ')}` : ''));
  } catch (err) { alert('تعذر قراءة الملف: ' + err.message); }
});

// ===== التصدير والاستيراد =====
function download(name, text, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
function csvCell(c) {
  let s = String(c ?? '');
  if (typeof c === 'string' && /^[=+\-@]/.test(s)) s = "'" + s; // منع حقن الصيغ في Excel
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
const downloadCSV = (name, rows) => download(name, '\ufeff' + rows.map(r => r.map(csvCell).join(',')).join('\r\n'), 'text/csv;charset=utf-8');

function planCSV() {
  const sim = simulate(state.debts, state.settings);
  return [['الشهر', ...sim.list.map(d => d.name), 'المجموع', 'المتبقي'],
    ...sim.rows.map(r => [r.ym, ...sim.list.map(d => r.pay[d.id] || 0), r.paid, r.remaining])];
}

const actions = {
  'new-debt': () => openDebt(null),
  edit: id => openDebt(id),
  del: id => {
    const d = debtById(id);
    if (d && confirm(`حذف "${d.name}" وأقساطه؟ (يبقى سجل مدفوعاته)`)) { state.debts = state.debts.filter(x => x.id !== id); save(); render(); }
  },
  inst: id => { instDebtId = id; $('#instForm').date.value = todayStr(); renderInst(); $('#instDialog').showModal(); },
  'close-inst': () => $('#instDialog').close(),
  viol: id => { instDebtId = id; $('#violForm').date.value = todayStr(); renderViol(); $('#violDialog').showModal(); },
  'close-viol': () => $('#violDialog').close(),
  fines: () => { // يفتح أول دين مخالفات، أو ينشئه إن لم يوجد
    let d = state.debts.find(x => x.type === 'fines');
    if (!d) {
      d = { id: uid(), name: 'المخالفات المرورية', type: 'fines', original: 0, remaining: 0, priority: 1, method: 'auto', monthly: 0,
        due: '', notes: '', garnished: false, installments: [], violations: [] };
      state.debts.push(d); save(); render();
    }
    actions.viol(d.id);
  },
  'ext-viol': id => { const v = debtById(instDebtId).violations.find(x => x.id === id); v.extension = !v.extension; save(); render(); },
  'del-viol': id => {
    const d = debtById(instDebtId), v = d.violations.find(x => x.id === id);
    if (!v || v.paymentId || !confirm('حذف المخالفة؟')) return;
    d.violations = d.violations.filter(x => x !== v);
    d.original = r2(Math.max(0, d.original - v.amount));
    d.remaining = r2(Math.max(0, d.remaining - v.amount));
    save(); render();
  },
  pay: id => payInstallment(instDebtId, id),
  undo: id => undoPayment(id),
  'del-inst': id => { const d = debtById(instDebtId); d.installments = d.installments.filter(i => i.id !== id); save(); render(); },
  'whatif-reset': () => { fillWhatIf(); render(); },
  'export-json': () => download(`debts-backup-${todayStr()}.json`, JSON.stringify(state, null, 2), 'application/json'),
  'export-plan-csv': () => downloadCSV(`plan-${todayStr()}.csv`, planCSV()),
  'export-pay-csv': () => downloadCSV(`payments-${todayStr()}.csv`,
    [['التاريخ', 'الدين', 'المبلغ'], ...state.payments.map(p => [p.date, debtById(p.debtId)?.name || p.debtName, p.amount])]),
  wipe: () => { if (confirm('حذف كل البيانات نهائيًا؟ صدّر نسخة احتياطية أولًا.')) { state = blank(); save(); render(); } }
};

document.addEventListener('click', e => {
  const t = e.target.closest('[data-act],[data-view]');
  if (!t) return;
  if (t.dataset.view) return show(t.dataset.view);
  actions[t.dataset.act]?.(t.dataset.id);
});

$('#importFile').addEventListener('change', async e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const data = normalize(JSON.parse(await file.text()));
    if (!confirm(`استيراد ${data.debts.length} دين و${data.payments.length} دفعة؟ سيتم استبدال البيانات الحالية.`)) return;
    state = data; save(); render();
    alert('تم الاستيراد.');
  } catch (err) { alert('تعذر الاستيراد: ' + err.message); }
});

$('#settingsForm').addEventListener('input', e => {
  const f = e.currentTarget;
  state.settings = { salary: num(f.salary.value), garnishPct: pct(f.garnishPct.value), living: num(f.living.value) };
  save(); render();
});
$('#whatifForm').addEventListener('input', render);
$('#logDebt').addEventListener('change', render);
$('#logMonth').addEventListener('change', render);

show('home');
window.caches?.keys().then(k => { $('#version').textContent = 'الإصدار: ' + (k.find(x => x.startsWith('debt-app')) || '—'); });
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  // عند نزول تحديث جديد: أعد تحميل الصفحة مرة واحدة لتظهر النسخة الجديدة فورًا (ليس عند أول تثبيت)
  const hadController = !!navigator.serviceWorker.controller;
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (hadController && !reloaded) { reloaded = true; location.reload(); } });
  navigator.serviceWorker.register('sw.js').then(r => r.update());
}
