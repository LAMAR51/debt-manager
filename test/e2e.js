// اختبار شامل في متصفح حقيقي: node test/e2e.js  (يحتاج Playwright و Python)
const { chromium, devices } = require('playwright');
const { spawn } = require('child_process');
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const PORT = 8765, URL = `http://localhost:${PORT}/`;
const shots = process.env.SHOTS; // مجلد اختياري لحفظ لقطات الشاشة

(async () => {
  const server = spawn('python3', ['-m', 'http.server', PORT, '--bind', '127.0.0.1'], { cwd: path.join(__dirname, '..'), stdio: 'ignore' });
  await new Promise(r => setTimeout(r, 800));
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ ...devices['iPhone 13'], acceptDownloads: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const alerts = [];
  page.on('dialog', d => { alerts.push(d.message()); d.accept(); });
  await page.clock.setFixedTime(new Date('2026-12-19T10:00:00')); // حسابات الحجز تعتمد على تاريخ اليوم
  const snap = async n => shots && await page.waitForTimeout(250) || shots && page.screenshot({ path: `${shots}/${n}.png`, fullPage: true });
  const text = sel => page.locator(sel).innerText();
  const st = () => page.evaluate(() => JSON.parse(localStorage.getItem('debt-app-v1')));

  try {
    await page.goto(URL);
    // 1) الإعدادات — بأرقام عربية لاختبار التحويل
    await page.click('[data-view=settings]');
    await page.fill('#settingsForm [name=salary]', '١٠٠٠٠');
    await page.fill('#settingsForm [name=garnishPct]', '33');
    await page.fill('#settingsForm [name=living]', '3000');
    const calc = await text('#settingsCalc');
    assert(calc.includes('3,300.00 ر.س') && calc.includes('6,700.00 ر.س') && calc.includes('3,700.00 ر.س'), 'حساب الحجز/الصافي/المتاح: ' + calc);

    // 2) إضافة ديون
    const addDebt = async d => {
      await page.click('[data-act=new-debt]');
      await page.fill('#debtForm [name=name]', d.name);
      await page.selectOption('#debtForm [name=type]', d.type);
      await page.fill('#debtForm [name=original]', d.original);
      if (d.remaining) await page.fill('#debtForm [name=remaining]', d.remaining);
      await page.selectOption('#debtForm [name=priority]', d.priority);
      await page.selectOption('#debtForm [name=method]', d.method);
      if (d.monthly) await page.fill('#debtForm [name=monthly]', d.monthly);
      if (d.due) await page.fill('#debtForm [name=due]', d.due);
      if (d.garnished) await page.check('#debtForm [name=garnished]');
      await page.click('#debtForm [value=save]');
    };
    await page.click('[data-view=debts]');
    await addDebt({ name: 'دين تجريبي أ', type: 'court', original: '20000', remaining: '15000', priority: '1', method: 'auto', garnished: true });
    await addDebt({ name: 'فاتورة تجريبية', type: 'bills', original: '3000', priority: '2', method: 'manual', monthly: '500', due: '2027-03-01' });
    await addDebt({ name: 'مخالفة تجريبية', type: 'fines', original: '1200', priority: '2', method: 'manual', monthly: '300', due: '2027-01-15' });
    let s = await st();
    assert.strictEqual(s.debts.length, 3);
    assert.strictEqual(s.debts[1].remaining, 3000, 'المتبقي الافتراضي = الأصلي');
    await snap('debts');

    // تعديل دين وإلغاء التعديل لا يغيّر شيئًا
    await page.locator('[data-act=edit]').first().click();
    await page.fill('#debtForm [name=name]', 'تغيير ملغى');
    await page.click('#debtForm [value=cancel]');
    assert.strictEqual((await st()).debts[0].name, 'دين تجريبي أ');

    // 4) اللوحة
    await page.click('[data-view=home]');
    let home = await text('#v-home');
    assert(home.includes('24,200.00 ر.س') && home.includes('19,200.00 ر.س') && home.includes('5,000.00 ر.س'), 'إجماليات اللوحة');
    assert(home.includes('20.7%'), 'نسبة الإنجاز');
    assert(home.includes('800.00 ر.س') && home.includes('2,900.00 ر.س'), 'الالتزامات والمتاح بعدها');
    assert(!home.includes('⚠️'), 'لا تنبيه');
    await snap('home');

    // 5) الخطة — حساب يدوي: ميزانية 4100/شهر. الترتيب: أ (1) ثم المخالفة (2، تستحق أبكر) ثم الفاتورة
    const sim = await page.evaluate(() => {
      const r = simulate(state.debts, state.settings, {}, new Date(2027, 0, 1));
      return { monthly: r.monthly, order: r.list.map(d => d.name), ends: r.list.map(d => d.end), n: r.rows.length, total: r.rows.reduce((t, x) => t + x.paid, 0), m5: r.rows[4].pay };
    });
    assert.strictEqual(sim.monthly, 4100);
    assert.deepStrictEqual(sim.order, ['دين تجريبي أ', 'مخالفة تجريبية', 'فاتورة تجريبية']);
    // أ: 15000/3300 → ينتهي الشهر 5. المخالفة: 1200/300 → الشهر 4. الفاتورة: 500×4=2000، وفي الشهر 5 تأخذ 500 → تنتهي 5
    assert.deepStrictEqual(sim.ends, ['2027-05', '2027-04', '2027-05']);
    assert.strictEqual(Math.round(sim.total * 100) / 100, 19200, 'مجموع الجدول = المتبقي');

    // كرة الثلج: بعد انتهاء دين يذهب مبلغه للتالي
    const snow = await page.evaluate(() => {
      const debts = [
        { id: 'a', name: 'a', priority: 1, due: '', remaining: 1000, method: 'manual', monthly: 500 },
        { id: 'b', name: 'b', priority: 2, due: '', remaining: 3000, method: 'manual', monthly: 500 }];
      const r = simulate(debts, { salary: 0, garnishPct: 0, living: 0 }, {}, new Date(2027, 0, 1));
      return r.rows.map(x => x.pay.b || 0);
    });
    assert.deepStrictEqual(snow, [500, 500, 1000, 1000], 'بعد انتهاء a ينتقل 500 إلى b');

    await page.click('[data-view=plan]');
    const plan = await text('#v-plan');
    assert(plan.includes('4,100.00 ر.س') && plan.includes('جدول شهر بشهر'));
    await snap('plan');
    const [planDl] = await Promise.all([page.waitForEvent('download'), page.click('#v-plan [data-act=export-plan-csv]')]);
    const csv = fs.readFileSync(await planDl.path(), 'utf8');
    assert(csv.startsWith('\ufeffالشهر,دين تجريبي أ,مخالفة تجريبية,فاتورة تجريبية,المجموع,المتبقي'), 'رأس CSV');
    assert.strictEqual(csv.trim().split('\r\n').length, 6, 'CSV: رأس + 5 أشهر');

    // 3) الأقساط: قسطان شهريان للمخالفة
    await page.click('[data-view=debts]');
    await page.locator('article', { hasText: 'مخالفة تجريبية' }).locator('[data-act=inst]').click();
    await page.fill('#instForm [name=date]', '2027-01-31');
    await page.fill('#instForm [name=amount]', '300');
    await page.fill('#instForm [name=to]', '2027-02-15');
    await page.click('#instForm button');
    s = await st();
    assert.deepStrictEqual(s.debts[2].installments.map(i => i.date), ['2027-01-31', '2027-02-28'], 'تواريخ الأقساط');
    await page.locator('#instBody [data-act=pay]').first().click();
    s = await st();
    assert.strictEqual(s.debts[2].remaining, 900);
    assert.strictEqual(s.payments.length, 1);
    assert.strictEqual(s.payments[0].amount, 300);
    await snap('installments');
    // تراجع
    await page.locator('#instBody [data-act=undo]').click();
    s = await st();
    assert.strictEqual(s.debts[2].remaining, 1200);
    assert.strictEqual(s.payments.length, 0);
    assert(!s.debts[2].installments.some(i => i.paymentId));
    // سداد الاثنين
    await page.locator('#instBody [data-act=pay]').first().click();
    await page.locator('#instBody [data-act=pay]').first().click();
    s = await st();
    assert.strictEqual(s.debts[2].remaining, 600);
    await page.click('[data-act=close-inst]');

    // نطاق تواريخ ثم قسط أخير بمبلغ مختلف (مثل جدول أقساط الجامعة)
    await page.locator('article', { hasText: 'دين تجريبي أ' }).locator('[data-act=inst]').click();
    await page.fill('#instForm [name=date]', '2026-12-27');
    await page.fill('#instForm [name=to]', '2027-03-27');
    await page.fill('#instForm [name=amount]', '416.50');
    await page.click('#instForm button');
    assert.strictEqual(await page.inputValue('#instForm [name=date]'), '2027-04-27', 'الحقل ينتقل للشهر التالي');
    await page.fill('#instForm [name=amount]', '916.50');
    await page.click('#instForm button');
    s = await st();
    assert.deepStrictEqual(s.debts[0].installments.map(i => [i.date, i.amount]),
      [['2026-12-27', 416.5], ['2027-01-27', 416.5], ['2027-02-27', 416.5], ['2027-03-27', 416.5], ['2027-04-27', 916.5]]);
    assert((await text('#instBody')).includes('2,582.50 ر.س'), 'مجموع الأقساط');
    await page.fill('#instForm [name=date]', '2027-05-01');
    await page.fill('#instForm [name=to]', '2027-04-01');
    await page.fill('#instForm [name=amount]', '1');
    await page.click('#instForm button');
    assert(alerts.at(-1).includes('بعد'), 'نطاق مقلوب مرفوض');
    assert.strictEqual((await st()).debts[0].installments.length, 5);
    await snap('installments');
    await page.click('[data-act=close-inst]');

    // قسط أكبر من المتبقي يُخصم بقدر المتبقي فقط
    await page.locator('article', { hasText: 'فاتورة تجريبية' }).locator('[data-act=inst]').click();
    await page.fill('#instForm [name=amount]', '5000');
    await page.click('#instForm button');
    await page.locator('#instBody [data-act=pay]').first().click();
    s = await st();
    assert.strictEqual(s.debts[1].remaining, 0);
    assert.strictEqual(s.payments.at(-1).amount, 3000);
    await page.click('[data-act=close-inst]');

    await page.click('[data-view=home]');
    home = await text('#v-home');
    assert(home.includes('8,600.00 ر.س'), 'المسدد بعد الدفعات = 5000+600+3000');
    assert(home.includes('300.00 ر.س'), 'الالتزامات بعد انتهاء الفاتورة');

    // 7) السجل والفلترة
    await page.click('[data-view=log]');
    assert((await text('#logList')).includes('3 عملية'));
    const fineId = s.debts[2].id;
    await page.selectOption('#logDebt', fineId);
    assert((await text('#logList')).includes('2 عملية'));
    await page.fill('#logMonth', '2000-01');
    await page.dispatchEvent('#logMonth', 'change');
    assert((await text('#logList')).includes('0 عملية'));
    await page.fill('#logMonth', '2026-12');
    await page.dispatchEvent('#logMonth', 'change');
    assert((await text('#logList')).includes('2 عملية'));
    await snap('log');

    // 6) ماذا لو: دفعة إضافية تقصّر المدة ولا تغيّر المحفوظ
    const before = await st();
    await page.click('[data-view=whatif]');
    await page.fill('#whatifForm [name=extra]', '3000');
    const wi = await text('#whatifResult');
    assert(wi.includes('أبكر'), 'السيناريو أبكر: ' + wi.slice(0, 200));
    await page.fill('#whatifForm [name=salary]', '5000');
    await page.fill('#whatifForm [name=extra]', '');
    assert((await text('#whatifResult')).includes('تتأخر'), 'راتب أقل = تأخير');
    await snap('whatif');
    assert.deepStrictEqual(await st(), before, 'ماذا لو لا يغيّر الحفظ');

    // 8) تصدير JSON → حذف الكل → استيراد
    await page.click('[data-view=settings]');
    const [dl] = await Promise.all([page.waitForEvent('download'), page.click('[data-act=export-json]')]);
    const backup = await dl.path();
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(backup, 'utf8')), await st());
    await page.click('[data-act=wipe]');
    assert.strictEqual((await st()).debts.length, 0);
    await page.setInputFiles('#importFile', backup);
    await page.waitForFunction(() => state.debts.length === 3);
    assert.deepStrictEqual(await st(), before, 'الاستيراد يعيد نفس البيانات');
    // ملف غير صالح يُرفض ولا يمس البيانات
    const bad = path.join(path.dirname(backup), 'bad.json');
    fs.writeFileSync(bad, '{"hello":1}');
    await page.setInputFiles('#importFile', bad);
    await page.waitForTimeout(300);
    assert.deepStrictEqual(await st(), before);

    // التراجع من السجل بعد الاستيراد
    await page.click('[data-view=log]');
    await page.locator('#logList [data-act=undo]').first().click();
    assert.strictEqual((await st()).payments.length, 2);

    // حقن HTML في الاسم يُعرض كنص
    await page.click('[data-view=debts]');
    await addDebt({ name: '<img src=x onerror=window.pwned=1>', type: 'other', original: '10', priority: '5', method: 'manual', monthly: '10' });
    assert.strictEqual(await page.evaluate(() => window.pwned), undefined);

    // التنبيه عند تجاوز الالتزامات
    await page.click('[data-view=settings]');
    await page.fill('#settingsForm [name=living]', '6500');
    await page.click('[data-view=home]');
    assert((await text('#v-home')).includes('أكبر من المتاح'), 'تنبيه الالتزامات');

    // المخالفات المرورية: تحويل التواريخ وحساب الحجز (المادة 75)
    const unit = await page.evaluate(() => ({
      hijri: hijriToISO(1448, 7, 10), feb31: parseDate('31/02/2026'), serial: parseDate('46266'), dmy: parseDate('١٥/١١/٢٠٢٦'),
      deadline: payDeadline({ date: '2026-11-04' }), ext: payDeadline({ date: '2026-11-04', extension: true }),
      csv: rowsToViolations(parseCSV('\ufeffرقم المخالفة,تاريخ المخالفة,قيمة المخالفة\r\n7,2026-01-01,50\r\n8,x,1'))
    }));
    assert.strictEqual(unit.hijri, '2026-12-19');
    assert.strictEqual(unit.feb31, null);
    assert.strictEqual(unit.serial, '2026-09-01');
    assert.strictEqual(unit.dmy, '2026-11-15');
    assert.strictEqual(unit.deadline, '2026-12-19', '30 + 15 يومًا');
    assert.strictEqual(unit.ext, '2027-03-04', '30 + 90 يومًا');
    assert.deepStrictEqual(unit.csv, { ok: [{ no: '7', date: '2026-01-01', amount: 50 }], bad: [3] });

    await page.click('[data-view=debts]');
    await addDebt({ name: 'مخالفات المرور', type: 'fines', original: '0', priority: '1', method: 'manual', monthly: '100' });
    const fines = page.locator('article', { hasText: 'مخالفات المرور' });
    await fines.locator('[data-act=viol]').click();
    const sample = path.join(__dirname, 'violations-sample.xlsx');
    await page.setInputFiles('#violFile', sample);
    await page.waitForFunction(() => state.debts.find(d => d.name === 'مخالفات المرور').violations.length === 4);
    const fd = () => st().then(x => x.debts.find(d => d.name === 'مخالفات المرور'));
    let f = await fd();
    assert.deepStrictEqual(f.violations.map(v => [v.no, v.date, v.amount]),
      [['1001', '2026-09-01', 500], ['1002', '2026-11-15', 300], ['1003', '2026-12-19', 150], ['1005', '2026-08-01', 200]]);
    assert.strictEqual(f.original, 1150);
    assert.strictEqual(f.remaining, 1150);
    assert(alerts.at(-1).includes('تمت إضافة 4') && alerts.at(-1).includes('1') && alerts.at(-1).includes('5'), 'رسالة الاستيراد: ' + alerts.at(-1));
    let vb = await text('#violBody');
    assert(vb.includes('2 — 700.00 ر.س'), 'محجوزة: 1001 و 1005');
    assert(vb.includes('يُحجز بعد 11 يوم'), '1002 آخر موعد 2026-12-30');
    await snap('violations');
    // استيراد نفس الملف لا يكرر
    await page.setInputFiles('#violFile', sample);
    await page.waitForTimeout(300);
    assert((await fd()).violations.length === 4 && alerts.at(-1).includes('تمت إضافة 0'));
    // إضافة يدوية ثم حذف
    await page.fill('#violForm [name=no]', '2001');
    await page.fill('#violForm [name=date]', '2026-12-01');
    await page.fill('#violForm [name=amount]', '100');
    await page.click('#violForm button');
    assert.strictEqual((await fd()).original, 1250);
    await page.locator('#violBody tr', { hasText: '2001' }).locator('[data-act=del-viol]').click();
    assert.strictEqual((await fd()).original, 1150);
    // مهلة 90 يومًا تلغي حجز 1001
    await page.locator('#violBody tr', { hasText: '1001' }).locator('[data-act=ext-viol]').click();
    vb = await text('#violBody');
    assert(vb.includes('1 — 200.00 ر.س'), 'بعد المهلة تبقى 1005 فقط محجوزة');
    // سداد المخالفة المحجوزة ثم التراجع
    await page.locator('#violBody tr', { hasText: '1005' }).locator('[data-act=pay]').click();
    f = await fd();
    assert.strictEqual(f.remaining, 950);
    assert((await text('#violBody')).includes('0 — 0.00 ر.س'));
    await page.locator('#violBody tr', { hasText: '1005' }).locator('[data-act=undo]').click();
    assert.strictEqual((await fd()).remaining, 1150);
    // خصم 25%: 1003 بتاريخ اليوم داخل مهلة الـ 45 يومًا، و 1005 (بعد 140 يومًا) بدون خصم
    vb = await text('#violBody');
    assert(vb.includes('بعد الخصم 112.50 ر.س\nحتى 2027-02-02'), 'خصم 1003');
    assert(vb.includes('توفّر لو سددت الآن') && vb.includes('112.50 ر.س'), 'التوفير = 75 + 37.5 (1002 و 1003)');
    assert.strictEqual((await fd()).violations.find(v => v.no === '1005').discount, 0);
    await page.locator('#violBody tr', { hasText: '1003' }).locator('[data-act=pay]').click();
    f = await fd();
    assert.strictEqual(f.original, 1112.5, 'الخصم يُسقط من أصل الدين');
    assert.strictEqual(f.remaining, 1000);
    assert.strictEqual((await st()).payments.at(-1).amount, 112.5, 'الدفعة بعد الخصم');
    assert((await text('#violBody')).includes('مسددة بخصم 37.50 ر.س'));
    await page.locator('#violBody tr', { hasText: '1003' }).locator('[data-act=undo]').click();
    f = await fd();
    assert.deepStrictEqual([f.original, f.remaining], [1150, 1150], 'التراجع يعيد المبلغ كاملًا');
    // بعد انتهاء الـ 45 يومًا لا يوجد خصم
    const late = await page.evaluate(() => discountOf({ date: '2026-11-03', amount: 100 }));
    const edge = await page.evaluate(() => discountOf({ date: '2026-11-04', amount: 100 }));
    assert.deepStrictEqual([late, edge], [0, 25], 'اليوم 45 آخر يوم للخصم');
    await page.click('[data-act=close-viol]');
    assert((await fines.innerText()).includes('محجوز منها 1 مخالفة بقيمة 200.00 ر.س'));
    await page.click('[data-view=home]');
    assert((await text('#v-home')).includes('المخالفات المرورية'));
    // ملف غير xlsx يُرفض برسالة واضحة
    await page.click('[data-view=debts]');
    await fines.locator('[data-act=viol]').click();
    fs.copyFileSync(bad, bad + '.xlsx');
    await page.setInputFiles('#violFile', bad + '.xlsx');
    await page.waitForTimeout(300);
    assert(alerts.at(-1).includes('ليس بصيغة xlsx'));
    await page.click('[data-act=close-viol]');

    // زر المخالفات في صفحة الديون: يفتح دين المخالفات الموجود، أو ينشئ واحدًا
    await page.click('[data-view=debts]');
    await page.click('#v-debts [data-act=fines]');
    assert((await text('#violBody')).includes('مخالفات: مخالفة تجريبية'));
    await page.click('[data-act=close-viol]');
    await page.evaluate(() => { state.debts = state.debts.filter(d => d.type !== 'fines'); render(); });
    await page.click('#v-debts [data-act=fines]');
    assert((await text('#violBody')).includes('مخالفات: المخالفات المرورية'));
    assert((await st()).debts.some(d => d.type === 'fines' && d.violations.length === 0));
    await page.click('[data-act=close-viol]');

    // PWA: يعمل بدون إنترنت بعد أول تحميل
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.reload();
    await ctx.setOffline(true);
    await page.reload();
    assert((await text('#title')) === 'الرئيسية', 'يفتح بدون إنترنت');
    assert((await page.locator('#version').textContent()).includes('debt-app-v'), 'رقم الإصدار');
    await ctx.setOffline(false);

    assert.deepStrictEqual(errors, [], 'أخطاء JS');
    console.log('✅ كل الاختبارات نجحت');
  } catch (e) {
    console.error('❌', e.message);
    process.exitCode = 1;
  } finally {
    await browser.close();
    server.kill();
  }
})();
