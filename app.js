/* وقفة — تتبع توقفات الماكينات
   نسخة 1: كل حاجة على الموبايل، IndexedDB، من غير سيرفر. */
'use strict';

/* ---------- أدوات صغيرة ---------- */
const $  = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const clamp = (n, a, b) => Math.min(b, Math.max(a, n));

/* الترتيب زي ماكيت الخطة: صيانة، كهربا، مشغّل، مادة خام، وتجهيز في الآخر */
const REASONS = [
  { id: 'maintenance', label: 'صيانة',     icon: 'i-wrench',  color: '#E0783D' },
  { id: 'power',       label: 'كهربا',     icon: 'i-bolt',    color: '#F5A623' },
  { id: 'operator',    label: 'مشغّل',     icon: 'i-user',    color: '#35C08A' },
  { id: 'material',    label: 'مادة خام',  icon: 'i-box',     color: '#4C8DFF' },
  { id: 'setup',       label: 'تجهيز',     icon: 'i-sliders', color: '#8A93A3' }
];
const REASON_BY_ID = Object.fromEntries(REASONS.map(r => [r.id, r]));

const AR_MONTH = new Intl.DateTimeFormat('ar-EG-u-nu-latn', { day: 'numeric', month: 'long' });
const AR_TIME  = new Intl.DateTimeFormat('ar-EG-u-nu-latn', { hour: 'numeric', minute: '2-digit', hour12: true });
const EN_NUM   = new Intl.NumberFormat('en-US');

const fmtHours = mins => {
  const h = Math.round((mins / 60) * 10) / 10;
  return Number.isInteger(h) ? EN_NUM.format(h) : h.toFixed(1);
};
const fmtMoney = egp => EN_NUM.format(Math.round(egp));
const fmtClock = ms => {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return [h, m, s].map(v => String(v).padStart(2, '0')).join(':');
};
const fmtDurNum = mins => (mins < 60
  ? { num: String(Math.round(mins)), unit: 'دقيقة' }
  : { num: fmtHours(mins), unit: 'ساعة' });

const fmtDur = mins => {
  const m = Math.max(0, Math.round(mins));
  if (m < 60) return `${m} دقيقة`;
  const h = Math.floor(m / 60), rest = m % 60;
  return rest ? `${h} س ${rest} د` : `${h} ساعة`;
};
const dayStart = d => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
const dayLabel = ts => {
  const today = dayStart(new Date());
  const that = dayStart(new Date(ts));
  const diff = Math.round((today - that) / 86400000);
  if (diff === 0) return 'اليوم';
  if (diff === 1) return 'امبارح';
  return AR_MONTH.format(new Date(ts));
};

/* ---------- قاعدة البيانات ---------- */
const DB_NAME = 'waqfa';
let db = null;

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains('settings')) d.createObjectStore('settings', { keyPath: 'key' });
      if (!d.objectStoreNames.contains('machines')) d.createObjectStore('machines', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('stoppages')) d.createObjectStore('stoppages', { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
const tx = (store, mode) => db.transaction(store, mode).objectStore(store);
const dbAll = store => new Promise((res, rej) => {
  const r = tx(store, 'readonly').getAll();
  r.onsuccess = () => res(r.result || []);
  r.onerror = () => rej(r.error);
});
const dbGet = (store, key) => new Promise((res, rej) => {
  const r = tx(store, 'readonly').get(key);
  r.onsuccess = () => res(r.result || null);
  r.onerror = () => rej(r.error);
});
const dbPut = (store, val) => new Promise((res, rej) => {
  const r = tx(store, 'readwrite').put(val);
  r.onsuccess = () => res(true);
  r.onerror = () => rej(r.error);
});
const dbDel = (store, key) => new Promise((res, rej) => {
  const r = tx(store, 'readwrite').delete(key);
  r.onsuccess = () => res(true);
  r.onerror = () => rej(r.error);
});
const dbClear = store => new Promise((res, rej) => {
  const r = tx(store, 'readwrite').clear();
  r.onsuccess = () => res(true);
  r.onerror = () => rej(r.error);
});

/* ---------- الحالة ---------- */
const S = {
  workshop: null,
  machines: [],
  stoppages: [],
  active: null,
  view: 'operator',
  period: 'month',
  selectedMachine: null,
  reasonMode: 'start',
  tick: null,
  modalShownFor: null,
  deferredInstall: null
};

/* ---------- حسابات ---------- */
function activeMinutes(now = Date.now()) {
  return S.active ? Math.max(0, (now - S.active.startedAt) / 60000) : 0;
}

function computeStats(from, to) {
  const rows = S.stoppages.filter(s => s.startedAt >= from && s.startedAt <= to);
  let minutes = 0, cost = 0;
  const byReason = {}, byMachine = {};

  const add = (machineId, reasonId, mins, rate) => {
    minutes += mins;
    cost += (mins / 60) * rate;
    byReason[reasonId] = (byReason[reasonId] || 0) + mins;
    if (!byMachine[machineId]) byMachine[machineId] = { minutes: 0, cost: 0 };
    byMachine[machineId].minutes += mins;
    byMachine[machineId].cost += (mins / 60) * rate;
  };

  rows.forEach(s => add(s.machineId, s.reason, s.minutes, s.rate));

  // الوقفة الشغالة دلوقتي بتتحسب بالوقت اللي عدّى
  if (S.active && S.active.startedAt >= from && S.active.startedAt <= to) {
    add(S.active.machineId, S.active.reason, activeMinutes(), S.active.rate);
  }

  const reasonList = Object.entries(byReason)
    .map(([id, m]) => ({ id, minutes: m, pct: minutes ? (m / minutes) * 100 : 0 }))
    .sort((a, b) => b.minutes - a.minutes);

  const machineList = S.machines.map(m => {
    const agg = byMachine[m.id] || { minutes: 0, cost: 0 };
    return { id: m.id, name: m.name, rate: m.rate, minutes: agg.minutes, cost: agg.cost };
  }).sort((a, b) => b.cost - a.cost);

  return {
    minutes, cost, count: rows.length,
    byReason: reasonList,
    byMachine: machineList,
    topReason: reasonList[0] || null,
    topMachine: machineList[0] && machineList[0].minutes > 0 ? machineList[0] : null
  };
}

function periodRange(period) {
  const now = Date.now();
  if (period === 'month') {
    const d = new Date();
    return [new Date(d.getFullYear(), d.getMonth(), 1).getTime(), now];
  }
  if (period === '30') return [now - 30 * 86400000, now];
  return [now - 7 * 86400000, now];
}

/* ---------- تشغيل ---------- */
async function boot() {
  db = await openDB();
  S.workshop = await dbGet('settings', 'workshop');
  S.machines = (await dbAll('machines')).filter(m => !m.archived).sort((a, b) => a.createdAt - b.createdAt);
  S.stoppages = (await dbAll('stoppages')).sort((a, b) => b.startedAt - a.startedAt);
  S.active = await dbGet('settings', 'active');

  if (!S.workshop || !S.machines.length) {
    showSetup();
  } else {
    enterApp();
  }
  registerSW();
  watchNetwork();
  watchInstall();
}

function showSetup() {
  $('#setup').hidden = false;
  $('#main').hidden = true;
  $('#setup-machines').innerHTML = '';
  addSetupRow('', '');
  addSetupRow('', '');
  if (S.workshop) $('#ws-name').value = S.workshop.name;
  $('#setup-go').addEventListener('click', finishSetup);
  $('#setup-add').addEventListener('click', () => addSetupRow('', ''));
}

function addSetupRow(name, rate) {
  const row = document.createElement('div');
  row.className = 'mrow';
  row.innerHTML = `
    <input class="m-name" type="text" placeholder="اسم الماكينة" value="${name ? escapeAttr(name) : ''}">
    <input class="m-rate" type="text" inputmode="numeric" placeholder="السعر" value="${rate ? escapeAttr(String(rate)) : ''}">
    <button class="m-del" type="button" aria-label="امسح"><svg><use href="#i-trash"/></svg></button>`;
  row.querySelector('.m-del').addEventListener('click', () => {
    if ($$('#setup-machines .mrow').length === 1) { row.querySelectorAll('input').forEach(i => i.value = ''); return; }
    row.remove();
  });
  $('#setup-machines').appendChild(row);
}

async function finishSetup() {
  const name = $('#ws-name').value.trim();
  const rows = $$('#setup-machines .mrow').map(r => ({
    name: r.querySelector('.m-name').value.trim(),
    rate: parseFloat(r.querySelector('.m-rate').value.replace(/[^\d.]/g, ''))
  })).filter(r => r.name);

  if (!name) { toast('اكتب اسم الورشة الأول'); $('#ws-name').focus(); return; }
  if (!rows.length) { toast('ضيف ماكينة واحدة على الأقل'); return; }
  const bad = rows.find(r => !isFinite(r.rate) || r.rate <= 0);
  if (bad) { toast(`اكتب سعر الساعة لـ ${bad.name}`); return; }

  const now = Date.now();
  S.workshop = { key: 'workshop', name, createdAt: now };
  await dbPut('settings', S.workshop);
  S.machines = [];
  for (let i = 0; i < rows.length; i++) {
    const m = { id: uid() + i, name: rows[i].name, rate: rows[i].rate, createdAt: now + i };
    await dbPut('machines', m);
    S.machines.push(m);
  }
  S.selectedMachine = S.machines[0].id;
  enterApp();
}

function enterApp() {
  $('#setup').hidden = true;
  $('#main').hidden = false;
  if (!S.selectedMachine || !S.machines.find(m => m.id === S.selectedMachine)) {
    S.selectedMachine = S.machines[0] ? S.machines[0].id : null;
  }
  bindApp();
  setView(S.active ? 'operator' : 'operator');
  renderAll();
}

/* ---------- ربط الأحداث ---------- */
let bound = false;
function bindApp() {
  if (bound) return;
  bound = true;

  $$('.tab').forEach(t => t.addEventListener('click', () => setView(t.dataset.goto)));
  $$('[data-goto]').forEach(b => {
    if (b.classList.contains('tab')) return;
    b.addEventListener('click', () => setView(b.dataset.goto));
  });

  $('#btn-stop').addEventListener('click', onStopPressed);
  $('#reason-cancel').addEventListener('click', closeReasonPanel);
  $('#btn-run').addEventListener('click', () => endStoppage());
  $('#live-fix').addEventListener('click', () => openReasonPanel('edit'));

  $('#period-seg').addEventListener('click', e => {
    const b = e.target.closest('.seg-btn');
    if (!b) return;
    S.period = b.dataset.period;
    $$('#period-seg .seg-btn').forEach(x => x.classList.toggle('is-on', x === b));
    renderDashboard();
  });

  $('#btn-settings').addEventListener('click', openSettings);
  $$('[data-close-sheet]').forEach(el => el.addEventListener('click', closeSettings));

  $('#btn-copy').addEventListener('click', async () => {
    const ok = await copyText($('#report-text').textContent);
    toast(ok ? 'التقرير اتنسخ، ابعته على واتساب' : 'معرفتش أنسخ، اختار النص بإيدك', ok);
  });
  $('#btn-wa').addEventListener('click', () => {
    const text = encodeURIComponent($('#report-text').textContent);
    window.open(`https://wa.me/?text=${text}`, '_blank', 'noopener');
  });

  $('#modal-still').addEventListener('click', () => {
    $('#modal').hidden = true;
    S.modalShownFor = S.active ? S.active.id : null;
  });
  $('#modal-done').addEventListener('click', async () => {
    $('#modal').hidden = true;
    await endStoppage();
  });

  setInterval(() => { if (S.active) renderLive(); }, 1000);
  setInterval(checkLongStoppage, 30000);
  setTimeout(checkLongStoppage, 1200);
}

function setView(view) {
  S.view = view;
  $$('.view').forEach(v => { v.hidden = v.id !== `view-${view}`; });
  $$('.tab').forEach(t => t.classList.toggle('is-on', t.dataset.goto === view));
  const sub = $('#tb-sub');
  if (view === 'operator') {
    sub.textContent = S.active ? 'جاري تسجيل وقفة' : 'شاشة العامل';
  } else if (view === 'dashboard') {
    sub.textContent = 'لوحة صاحب الورشة';
  } else {
    sub.textContent = 'التقرير الأسبوعي';
  }
  if (view === 'dashboard') renderDashboard();
  if (view === 'report') renderReport();
  if (view === 'operator') renderOperator();
  window.scrollTo({ top: 0, behavior: 'instant' in window ? 'instant' : 'auto' });
}

/* ---------- شاشة العامل ---------- */
function renderAll() {
  $('#tb-title').textContent = S.workshop ? S.workshop.name : 'الورشة';
  renderOperator();
  renderDashboard();
  renderReport();
}

function renderOperator() {
  const idle = $('#op-idle'), live = $('#op-live'), panel = $('#reason-panel');
  if (S.active) {
    idle.hidden = true;
    panel.hidden = true;
    live.hidden = false;
    renderLive();
    if (S.view === 'operator') $('#tb-sub').textContent = 'جاري تسجيل وقفة';
    return;
  }
  live.hidden = true;
  idle.hidden = false;
  if (S.view === 'operator') {
    const m = currentMachine();
    $('#tb-sub').textContent = S.machines.length === 1 && m ? m.name : 'شاشة العامل';
  }

  const picker = $('#machine-picker');
  const chips = $('#machine-chips');
  if (S.machines.length > 1) {
    picker.hidden = false;
    chips.innerHTML = '';
    S.machines.forEach(m => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'chip' + (m.id === S.selectedMachine ? ' is-on' : '');
      b.textContent = m.name;
      b.addEventListener('click', () => { S.selectedMachine = m.id; renderOperator(); });
      chips.appendChild(b);
    });
  } else {
    picker.hidden = true;
  }

  if (!panel.hidden) buildReasonGrid();
}

function currentMachine() {
  return S.machines.find(m => m.id === S.selectedMachine) || S.machines[0] || null;
}

function onStopPressed() {
  if (S.active) return;
  if (!currentMachine()) { toast('ضيف ماكينة من الإعدادات الأول'); return; }
  if (S.machines.length > 1 && !S.selectedMachine) { toast('اختار الماكينة الأول'); return; }
  openReasonPanel('start');
}

function openReasonPanel(mode) {
  S.reasonMode = mode;
  $('#op-idle').hidden = true;
  $('#op-live').hidden = true;
  $('#reason-panel').hidden = false;
  buildReasonGrid();
}

function closeReasonPanel() {
  $('#reason-panel').hidden = true;
  renderOperator();
}

function buildReasonGrid() {
  const grid = $('#reason-grid');
  grid.innerHTML = '';
  REASONS.forEach((r, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'reason-btn' + (i === 4 ? ' wide' : '');
    b.dataset.reason = r.id;
    b.innerHTML = `<span class="r-ico"><svg><use href="#${r.icon}"/></svg></span><span>${r.label}</span>`;
    b.addEventListener('click', () => pickReason(r.id));
    grid.appendChild(b);
  });
}

async function pickReason(reasonId) {
  if (S.reasonMode === 'edit' && S.active) {
    S.active.reason = reasonId;
    await dbPut('settings', S.active);
    $('#reason-panel').hidden = true;
    renderOperator();
    renderDashboard();
    renderReport();
    return;
  }
  const m = currentMachine();
  const rec = {
    key: 'active', id: uid(), machineId: m.id, machineName: m.name,
    rate: m.rate, reason: reasonId, startedAt: Date.now()
  };
  S.active = rec;
  await dbPut('settings', rec);
  $('#reason-panel').hidden = true;
  $('#op-idle').hidden = true;
  $('#op-live').hidden = false;
  renderLive();
  $('#tb-sub').textContent = 'جاري تسجيل وقفة';
}

function renderLive() {
  const a = S.active;
  if (!a) return;
  const elapsed = Date.now() - a.startedAt;
  const r = REASON_BY_ID[a.reason] || REASONS[0];
  const chip = $('#live-reason');
  chip.textContent = r.label;
  chip.style.color = r.color;
  chip.style.borderColor = hexA(r.color, .38);
  chip.style.background = hexA(r.color, .13);
  $('#live-machine').textContent = a.machineName;
  $('#live-clock').textContent = fmtClock(elapsed);
  $('#live-since').textContent = `واقفة من ${AR_TIME.format(new Date(a.startedAt))}`;
  $('#live-cost').textContent = `التكلفة لحد دلوقتي: ${fmtMoney((elapsed / 3600000) * a.rate)} جنيه`;
}

async function endStoppage() {
  const a = S.active;
  if (!a) return;
  const endedAt = Date.now();
  const minutes = Math.max(1, Math.round((endedAt - a.startedAt) / 60000));
  const rec = {
    id: a.id, machineId: a.machineId, machineName: a.machineName, rate: a.rate,
    reason: a.reason, startedAt: a.startedAt, endedAt, minutes,
    cost: Math.round((minutes / 60) * a.rate * 100) / 100
  };
  await dbPut('stoppages', rec);
  await dbDel('settings', 'active');
  S.stoppages.push(rec);
  S.stoppages.sort((x, y) => y.startedAt - x.startedAt);
  S.active = null;
  S.modalShownFor = null;

  renderOperator();
  renderDashboard();
  renderReport();
  toast(`اتسجلت · ${fmtDur(minutes)} · ${fmtMoney(rec.cost)} جنيه`, true);
}

function checkLongStoppage() {
  if (!S.active) return;
  if (S.modalShownFor === S.active.id) return;
  if (Date.now() - S.active.startedAt < 3 * 3600000) return;
  S.modalShownFor = S.active.id;
  $('#modal-text').textContent = `${S.active.machineName} واقفة من أكتر من 3 ساعات. لو خلصت من وقت، اقفلها.`;
  $('#modal').hidden = false;
}

/* ---------- اللوحة ---------- */
function renderDashboard() {
  const [from, to] = periodRange(S.period);
  const st = computeStats(from, to);
  const has = st.minutes > 0 || st.count > 0;
  $('#dash-empty').hidden = has;
  $('#dash-body').hidden = !has;
  if (!has) return;

  const hKpi = fmtDurNum(st.minutes);
  $('#kpi-hours').textContent = hKpi.num;
  $('#kpi-hours-unit').textContent = hKpi.unit;
  $('#kpi-cost').textContent = fmtMoney(st.cost);
  if (st.topReason) {
    const r = REASON_BY_ID[st.topReason.id];
    $('#kpi-top').textContent = r ? r.label : '—';
    $('#kpi-top').style.color = r ? r.color : '';
    $('#kpi-top-sub').textContent = `${Math.round(st.topReason.pct)}% من الوقت`;
  } else {
    $('#kpi-top').textContent = 'مفيش بيانات';
    $('#kpi-top-sub').textContent = 'لسه';
  }

  // ترتيب الماكينات
  const maxCost = Math.max(...st.byMachine.map(m => m.cost), 1);
  const rank = $('#machine-rank');
  rank.innerHTML = '';
  st.byMachine.forEach((m, i) => {
    const row = document.createElement('div');
    row.className = 'rank-row' + (m.minutes === 0 ? ' is-zero' : (i === 0 ? ' is-worst' : ''));
    const pct = m.cost > 0 ? clamp((m.cost / maxCost) * 100, 6, 100) : 0;
    const hm = fmtDurNum(m.minutes);
    row.innerHTML = `
      <div class="rank-top">
        <span class="rank-name">${escapeHtml(m.name)}</span>
        <span class="rank-val">${hm.num} <small>${hm.unit}</small></span>
      </div>
      <div class="rank-track"><div class="rank-fill" style="width:${pct}%"></div></div>
      <span class="rank-cost">${fmtMoney(m.cost)} جنيه · ${EN_NUM.format(m.rate)} جنيه/ساعة</span>`;
    rank.appendChild(row);
  });

  // توزيع الأسباب
  const bar = $('#reason-bar'), legend = $('#reason-legend');
  bar.innerHTML = ''; legend.innerHTML = '';
  const hTot = fmtDurNum(st.minutes);
  $('#reasons-total').textContent = `${hTot.num} ${hTot.unit}`;
  st.byReason.forEach(r => {
    const meta = REASON_BY_ID[r.id] || { label: r.id, color: '#8A93A3' };
    const seg = document.createElement('span');
    seg.style.width = `${r.pct}%`;
    seg.style.background = meta.color;
    bar.appendChild(seg);
    const item = document.createElement('div');
    item.className = 'legend-item';
    item.innerHTML = `<span class="legend-dot" style="background:${meta.color}"></span>
      <span>${meta.label}</span><span class="legend-pct">${Math.round(r.pct)}%</span>`;
    legend.appendChild(item);
  });

  // آخر 5
  const recent = $('#recent-list');
  recent.innerHTML = '';
  const last = S.stoppages.filter(s => s.startedAt >= from && s.startedAt <= to).slice(0, 5);
  if (!last.length) {
    recent.innerHTML = `<p class="card-sub">مفيش وقفات مسجلة في الفترة دي.</p>`;
  }
  last.forEach(s => {
    const meta = REASON_BY_ID[s.reason] || { label: s.reason, color: '#8A93A3' };
    const row = document.createElement('div');
    row.className = 'recent-row';
    row.innerHTML = `
      <span class="recent-dot" style="background:${meta.color}"></span>
      <div class="recent-main">
        <span class="recent-machine">${escapeHtml(s.machineName)}</span>
        <span class="recent-meta">${meta.label} · ${dayLabel(s.startedAt)} ${AR_TIME.format(new Date(s.startedAt))}</span>
      </div>
      <span class="recent-dur">${fmtDur(s.minutes)}</span>`;
    recent.appendChild(row);
  });
}

/* ---------- التقرير ---------- */
function renderReport() {
  const now = Date.now();
  const from = now - 7 * 86400000;
  const st = computeStats(from, now);
  const prev = computeStats(now - 14 * 86400000, from);

  $('#report-range').textContent = `${AR_MONTH.format(new Date(from))} إلى ${AR_MONTH.format(new Date(now))}`;
  const hRep = fmtDurNum(st.minutes);
  $('#rep-hours').textContent = `${hRep.num} ${hRep.unit}`;
  $('#rep-cost').textContent = `${fmtMoney(st.cost)} جنيه`;
  const topR = st.topReason ? REASON_BY_ID[st.topReason.id] : null;
  $('#rep-reason').textContent = topR ? `${topR.label} ${Math.round(st.topReason.pct)}%` : 'مفيش بيانات';
  $('#rep-machine').textContent = st.topMachine ? st.topMachine.name : 'مفيش بيانات';

  const delta = $('#report-delta');
  if (prev.minutes > 0 && st.minutes > 0) {
    const diff = st.minutes - prev.minutes;
    const pct = Math.round((Math.abs(diff) / prev.minutes) * 100);
    delta.textContent = diff === 0
      ? 'زي الأسبوع اللي فات بالظبط.'
      : (diff > 0 ? `أكتر من الأسبوع اللي فات بـ ${pct}%` : `أقل من الأسبوع اللي فات بـ ${pct}%`);
  } else if (st.minutes > 0) {
    delta.textContent = 'أول أسبوع فيه أرقام. مفيش أسبوع قبله نقارن بيه.';
  } else {
    delta.textContent = '';
  }

  const lines = [];
  lines.push(`تقرير وقفة · ${S.workshop ? S.workshop.name : 'الورشة'}`);
  lines.push(`آخر 7 أيام (${AR_MONTH.format(new Date(from))} إلى ${AR_MONTH.format(new Date(now))})`);
  lines.push('');
  if (st.minutes === 0) {
    lines.push('مفيش توقفات مسجلة الأسبوع ده.');
  } else {
    lines.push(`التوقف: ${hRep.num} ${hRep.unit}`);
    lines.push(`التكلفة التقديرية: ${fmtMoney(st.cost)} جنيه`);
    if (topR) lines.push(`أكبر سبب: ${topR.label} (${Math.round(st.topReason.pct)}%)`);
    if (st.topMachine) {
      const hm = fmtDurNum(st.topMachine.minutes);
      lines.push(`أكتر ماكينة: ${st.topMachine.name} (${hm.num} ${hm.unit})`);
    }
    lines.push(`عدد الوقفات: ${EN_NUM.format(st.count)}`);
  }
  lines.push('');
  lines.push('وقفة · تتبع توقفات الماكينات');
  $('#report-text').textContent = lines.join('\n');
}

/* ---------- الإعدادات ---------- */
function openSettings() {
  $('#sheet').hidden = false;
  $('#set-ws').value = S.workshop ? S.workshop.name : '';
  renderSettingsMachines();
  $('#btn-install').hidden = !S.deferredInstall;
}

function closeSettings() { $('#sheet').hidden = true; }

function renderSettingsMachines() {
  const wrap = $('#set-machines');
  wrap.innerHTML = '';
  S.machines.forEach(m => {
    const row = document.createElement('div');
    row.className = 'mrow';
    row.innerHTML = `
      <input class="m-name" type="text" value="${escapeAttr(m.name)}">
      <input class="m-rate" type="text" inputmode="numeric" value="${escapeAttr(String(m.rate))}">
      <button class="m-del" type="button" aria-label="امسح"><svg><use href="#i-trash"/></svg></button>`;
    const [nameIn, rateIn] = row.querySelectorAll('input');
    nameIn.addEventListener('change', async () => {
      const v = nameIn.value.trim();
      if (!v) { nameIn.value = m.name; return; }
      m.name = v; await dbPut('machines', m); renderAll(); toast('اتحفظ');
    });
    rateIn.addEventListener('change', async () => {
      const v = parseFloat(rateIn.value.replace(/[^\d.]/g, ''));
      if (!isFinite(v) || v <= 0) { rateIn.value = m.rate; return; }
      m.rate = v; await dbPut('machines', m); renderAll(); toast('اتحفظ');
    });
    row.querySelector('.m-del').addEventListener('click', async () => {
      if (S.machines.length === 1) { toast('لازم ماكينة واحدة على الأقل'); return; }
      if (!confirm(`تشيل «${m.name}»؟ الوقفات المسجلة عليها هتفضل في الأرقام.`)) return;
      await dbDel('machines', m.id);
      S.machines = S.machines.filter(x => x.id !== m.id);
      if (S.selectedMachine === m.id) S.selectedMachine = S.machines[0].id;
      renderSettingsMachines(); renderAll();
    });
    wrap.appendChild(row);
  });
}

async function addMachineFromSettings() {
  const m = { id: uid(), name: 'ماكينة جديدة', rate: 75, createdAt: Date.now() };
  await dbPut('machines', m);
  S.machines.push(m);
  renderSettingsMachines(); renderAll();
  const rows = $$('#set-machines .mrow');
  const last = rows[rows.length - 1];
  if (last) { last.querySelector('.m-name').focus(); last.querySelector('.m-name').select(); }
}

/* ---------- نسخ احتياطي ---------- */
function exportBackup() {
  const data = {
    app: 'waqfa', version: 1, exportedAt: new Date().toISOString(),
    workshop: S.workshop, machines: S.machines, stoppages: S.stoppages, active: S.active
  };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const d = new Date();
  a.href = url;
  a.download = `waqfa-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}.json`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 3000);
  toast('النسخة نزلت', true);
}

async function importBackup(file) {
  try {
    const text = await file.text();
    const data = JSON.parse(text);
    if (!data || data.app !== 'waqfa' || !Array.isArray(data.machines)) throw new Error('bad');
    if (!confirm('النسخة دي هتستبدل اللي على الموبايل دلوقتي. نكمل؟')) return;
    await dbClear('machines'); await dbClear('stoppages'); await dbClear('settings');
    S.workshop = data.workshop; S.machines = data.machines; S.stoppages = data.stoppages || []; S.active = data.active || null;
    await dbPut('settings', S.workshop);
    for (const m of S.machines) await dbPut('machines', m);
    for (const s of S.stoppages) await dbPut('stoppages', s);
    if (S.active) await dbPut('settings', S.active);
    S.selectedMachine = S.machines[0] ? S.machines[0].id : null;
    closeSettings(); renderAll(); toast('النسخة اتحملت', true);
  } catch (e) {
    toast('الملف ده مش نسخة وقفة');
  }
}

async function resetAll() {
  if (!confirm('هتمسح الورشة والماكينات وكل الوقفات من الموبايل. مفيش رجوع. متأكد؟')) return;
  await dbClear('machines'); await dbClear('stoppages'); await dbClear('settings');
  S.workshop = null; S.machines = []; S.stoppages = []; S.active = null; S.selectedMachine = null;
  closeSettings();
  $('#setup').hidden = false;
  $('#main').hidden = true;
  $('#setup-machines').innerHTML = '';
  addSetupRow('', ''); addSetupRow('', '');
  $('#ws-name').value = '';
}

/* ---------- أدوات واجهة ---------- */
let toastTimer = null;
function toast(msg, good = false) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.toggle('is-good', !!good);
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 2600);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (e) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch (err) { return false; }
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
const escapeAttr = escapeHtml;

function hexA(hex, alpha) {
  const h = hex.replace('#', '');
  const n = parseInt(h.length === 3 ? h.split('').map(c => c + c).join('') : h, 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
}

function watchNetwork() {
  const pill = $('#offline-pill');
  const upd = () => { pill.hidden = navigator.onLine; };
  window.addEventListener('online', upd);
  window.addEventListener('offline', upd);
  upd();
}

function watchInstall() {
  window.addEventListener('beforeinstallprompt', e => {
    e.preventDefault();
    S.deferredInstall = e;
    $('#btn-install').hidden = false;
  });
}

function registerSW() {
  if (!('serviceWorker' in navigator)) return;
  const go = () => navigator.serviceWorker.register('./sw.js').catch(() => {});
  if (document.readyState === 'complete') go();
  else window.addEventListener('load', go);
}

/* ---------- أزرار الإعدادات (بعد الربط) ---------- */
document.addEventListener('DOMContentLoaded', () => {
  $('#set-add').addEventListener('click', addMachineFromSettings);
  $('#set-ws').addEventListener('change', async () => {
    const v = $('#set-ws').value.trim();
    if (!v) return;
    S.workshop = { ...(S.workshop || {}), key: 'workshop', name: v };
    await dbPut('settings', S.workshop);
    $('#tb-title').textContent = v;
    renderReport();
    toast('اتحفظ');
  });
  $('#btn-export').addEventListener('click', exportBackup);
  $('#btn-import').addEventListener('click', () => $('#file-import').click());
  $('#file-import').addEventListener('change', e => {
    const f = e.target.files && e.target.files[0];
    if (f) importBackup(f);
    e.target.value = '';
  });
  $('#btn-reset').addEventListener('click', resetAll);
  $('#btn-install').addEventListener('click', async () => {
    if (!S.deferredInstall) return;
    S.deferredInstall.prompt();
    const choice = await S.deferredInstall.userChoice;
    if (choice.outcome === 'accepted') toast('اتثبت على الشاشة', true);
    S.deferredInstall = null;
    $('#btn-install').hidden = true;
  });

  boot().catch(err => {
    console.error(err);
    document.body.insertAdjacentHTML('beforeend',
      '<p style="padding:24px;color:#F0605F">حصلت مشكلة في التشغيل. اقفل التطبيق وافتحه تاني.</p>');
  });
});
