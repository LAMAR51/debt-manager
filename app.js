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
function num(v) {
  const s = String(v ?? '')
    .replace(/[٠-٩]/g, c => c.charCodeAt(0) - 0x660)
    .replace(/[۰-۹]/g, c => c.charCodeAt(0) - 0x6F0)
    .replace(/٫/g, '.').replace(/[,٬\s]/g, '');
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
  const d = debtById(debtId), i = d?.installments.find(x => x.id === instId);
  if (!d || !i || i.paymentId) return;
  const applied = r2(Math.min(i.amount, d.remaining));
  if (applied <= 0) return alert('هذا الدين مسدد بالكامل.');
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
    const i = d.installments.find(x => x.paymentId === p.id);
    if (i) i.paymentId = null;
  }
  state.payments = state.payments.filter(x => x.id !== payId);
  save(); render();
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
    <div class="card"><h2>السداد الشهري (آخر 12 شهر)</h2>${bars(last12Payments())}</div>`;
}

function renderDebts() {
  const list = sortDebts(state.debts);
  $('#debtList').innerHTML = list.length ? list.map(d => {
    const r = d.original > 0 ? Math.min(1, Math.max(0, (d.original - d.remaining) / d.original)) : 0;
    const unpaid = d.installments.filter(i => !i.paymentId).length;
    return `<article class="card debt ${d.remaining <= 0 ? 'done' : ''}">
      <div class="row"><h3>${esc(d.name)}</h3><span class="pill p${d.priority}">أولوية ${d.priority}</span></div>
      <div class="tags"><span class="tag">${TYPES[d.type]}</span>
        <span class="tag">${d.method === 'auto' ? 'من حجز الراتب' : 'يدوي ' + money(d.monthly) + ' شهريًا'}</span>
        ${d.garnished ? '<span class="tag warn">محجوز</span>' : ''}
        ${d.remaining <= 0 ? '<span class="tag ok">مسدد ✓</span>' : ''}</div>
      <div class="row"><span>المتبقي <b>${money(d.remaining)}</b></span><small class="muted">من ${money(d.original)}</small></div>
      <div class="progress"><span style="width:${(r * 100).toFixed(1)}%"></span></div>
      ${d.due ? `<small class="muted">الاستحقاق: ${esc(d.due)}</small>` : ''}
      ${d.notes ? `<p class="notes">${esc(d.notes)}</p>` : ''}
      <div class="btns">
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
    <div class="row"><span>المتبقي</span><b>${money(d.remaining)}</b></div>
    ${list.length ? `<table><thead><tr><th>التاريخ</th><th>المبلغ</th><th></th></tr></thead><tbody>
    ${list.map(i => `<tr class="${i.paymentId ? 'paid' : ''}"><td>${esc(i.date)}</td><td>${money(i.amount)}</td><td class="nowrap">
      ${i.paymentId ? `<button class="btn sm" data-act="undo" data-id="${esc(i.paymentId)}">تراجع</button>`
        : `<button class="btn sm primary" data-act="pay" data-id="${esc(i.id)}">تم السداد</button>
           <button class="btn sm danger" data-act="del-inst" data-id="${esc(i.id)}" aria-label="حذف القسط">✕</button>`}
    </td></tr>`).join('')}</tbody></table>` : '<p class="empty">لا توجد أقساط.</p>'}`;
}

let view = 'home';
const TITLES = { home: 'الرئيسية', debts: 'الديون', plan: 'خطة السداد', whatif: 'ماذا لو؟', log: 'سجل المدفوعات', settings: 'الإعدادات' };
function render() {
  ({ home: renderHome, debts: renderDebts, plan: renderPlan, whatif: renderWhatIf, log: renderLog, settings: renderSettings })[view]();
  if ($('#instDialog').open) renderInst();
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
  if (!f.name.value.trim() || original <= 0) { e.preventDefault(); return alert('أدخل الاسم والمبلغ الأصلي.'); }
  const method = f.method.value === 'manual' ? 'manual' : 'auto';
  const data = {
    name: f.name.value.trim(), type: f.type.value, original,
    remaining: f.remaining.value.trim() === '' ? original : num(f.remaining.value),
    priority: +f.priority.value, method, monthly: method === 'manual' ? num(f.monthly.value) : 0,
    due: f.due.value, notes: f.notes.value.trim(), garnished: f.garnished.checked
  };
  const d = debtById(f.id.value);
  if (d) Object.assign(d, data);
  else state.debts.push({ id: uid(), installments: [], ...data });
  save(); render();
});

// ===== نموذج الأقساط =====
$('#instForm').addEventListener('submit', e => {
  e.preventDefault();
  const f = e.target, d = debtById(instDebtId), amount = num(f.amount.value);
  const count = Math.min(120, Math.max(1, parseInt(num(f.count.value), 10) || 1));
  if (!d || !f.date.value || amount <= 0) return alert('أدخل التاريخ والمبلغ.');
  const [y, m, day] = f.date.value.split('-').map(Number);
  for (let k = 0; k < count; k++) {
    const dt = new Date(y, m - 1 + k, 1);
    const last = new Date(dt.getFullYear(), dt.getMonth() + 1, 0).getDate(); // يوم 31 لا يقفز للشهر التالي
    const date = `${ymOf(dt.getFullYear(), dt.getMonth())}-${String(Math.min(day, last)).padStart(2, '0')}`;
    d.installments.push({ id: uid(), date, amount, paymentId: null });
  }
  f.amount.value = ''; f.count.value = 1;
  save(); render();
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
if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js');
