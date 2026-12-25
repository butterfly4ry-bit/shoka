/* =============================================================
   書架 — 蔵書目録  (offline-first PWA)
   すべてのデータは localStorage に保管し、共有はURLかJSONで行う。
   ============================================================= */
'use strict';

const KEY = 'shoka.library.v1';
const $  = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

/* ---------- 状態 ---------- */
let state = {
  works: [],
  shelves: [],          // [{ id, name, theme }]
  current: '',          // いま開いている棚
  settings: { tategaki: false, size: 17, shelfMode: 'series', shelfLook: 'spine' }
};

// 棚の装い
const THEMES = [
  { key: 'classic', name: '古　書', note: '羊皮紙と革、金の箔' },
  { key: 'gothic',  name: '黒　檀', note: '黒檀と鉛、銀の箔' }
];
const themeOf = key => THEMES.find(t => t.key === key) || THEMES[0];
let query = '';
let deferredInstall = null;
let lastHash = '', cameFrom = '';   // 直前に見ていた画面
let fromGroup = null;               // どのまとまりから話を開いたか

/* ---------- 蔵（保管所） ----------
   localStorage はおよそ五百万字で頭打ちになり、超えると黙って書けなくなる。
   蔵書が増えても困らないよう、本体は IndexedDB に納める。
   古い端末のために、localStorage も最後の手だてとして残す。 */
const DB_NAME = 'shoka.library';
const DOC_ID = 'state';
let db = null;
let dirty = false, saving = false, saveTimer = null, storeBroken = false;

function openStore() {
  if (db) return Promise.resolve(db);
  return new Promise((res, rej) => {
    if (!window.indexedDB) return rej(new Error('IndexedDB が使えません'));
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains('doc')) d.createObjectStore('doc');
    };
    req.onsuccess = () => { db = req.result; res(db); };
    req.onerror = () => rej(req.error);
  });
}
function docGet() {
  return new Promise((res, rej) => {
    const r = db.transaction(['doc'], 'readonly').objectStore('doc').get(DOC_ID);
    r.onsuccess = () => res(r.result || null);
    r.onerror = () => rej(r.error);
  });
}
function docPut(doc) {
  return new Promise((res, rej) => {
    const t = db.transaction(['doc'], 'readwrite');
    t.objectStore('doc').put(doc, DOC_ID);
    t.oncomplete = res;
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error);
  });
}

async function load() {
  let parsed = null;
  let movedIn = false;

  try {
    await openStore();
    parsed = await docGet();
  } catch (e) {
    console.warn('蔵を開けません', e);
    storeBroken = true;
  }

  // 蔵が空なら、古い保管所（localStorage）から引き継ぐ
  if (!parsed) {
    try {
      const raw = localStorage.getItem(KEY);
      if (raw) { parsed = JSON.parse(raw); movedIn = true; }
    } catch (e) { console.warn('古い蔵書の読み込みに失敗しました', e); }
  }

  if (parsed) {
    state.works = Array.isArray(parsed.works) ? parsed.works.map(normalize) : [];
    state.settings = Object.assign(state.settings, parsed.settings || {});
    state.shelves = Array.isArray(parsed.shelves) ? parsed.shelves : [];
    state.current = parsed.current || '';
    if (state.settings.shelfMode === 'timeline') state.settings.shelfMode = 'world';
  }

  // はじめて開いたときは、表と裏の二つの棚を建てる
  if (!state.shelves.length) {
    state.shelves = [
      { id: 'omote', name: '表', theme: 'classic' },
      { id: 'ura',   name: '裏', theme: 'gothic' }
    ];
  }
  if (!state.shelves.some(s => s.id === state.current)) state.current = state.shelves[0].id;
  // 棚を持たない蔵書は、はじめの棚に納める
  const first = state.shelves[0].id;
  for (const w of state.works) if (!w.shelf || !state.shelves.some(s => s.id === w.shelf)) w.shelf = first;

  // 引っ越してきたときは、すぐ新しい蔵に納め直す（古い方は控えとして残す）
  if (movedIn && !storeBroken) {
    try { await docPut(snapshot()); console.info('蔵書を新しい蔵へ移しました'); }
    catch (e) { console.error('引っ越しに失敗しました', e); }
  }
  if (navigator.storage?.persist) { try { await navigator.storage.persist(); } catch (e) {} }
}

// いまの棚の蔵書だけを見る
function lib() {
  return state.works.filter(w => w.shelf === state.current);
}
function shelfNow() {
  return state.shelves.find(s => s.id === state.current) || state.shelves[0];
}

function snapshot() {
  return {
    works: state.works, shelves: state.shelves, current: state.current,
    settings: state.settings, savedAt: Date.now()
  };
}

// 書き込みは少し待ってからまとめて行う（打つたびに蔵を開けないように）
function save() {
  dirty = true;
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; flush(); }, 180);
}

async function flush() {
  if (saving || !dirty) return;
  saving = true;
  dirty = false;
  const doc = snapshot();
  try {
    if (storeBroken) throw new Error('蔵が開いていません');
    await docPut(doc);
    warnSave(false);
  } catch (e) {
    console.error('蔵に納められません', e);
    try {                                   // 最後の手だて
      localStorage.setItem(KEY, JSON.stringify(doc));
      warnSave(false);
    } catch (e2) {
      console.error(e2);
      warnSave(true);
    }
  } finally {
    saving = false;
    if (dirty) flush();
  }
}

// 納められていないときは、消えずに残る報せを出す
function warnSave(on) {
  let bar = $('#save-warn');
  if (!on) { if (bar) bar.remove(); return; }
  if (bar) return;
  bar = document.createElement('div');
  bar.id = 'save-warn';
  bar.className = 'save-warn';
  bar.innerHTML = '蔵書を保管できていません。書庫から <strong>JSONで保存</strong> して控えを取ってください。';
  document.body.appendChild(bar);
}

function normalize(w) {
  return {
    id: w.id || uid(),
    title: (w.title || '無題').trim(),
    shelf: w.shelf || '',
    series: (w.series || '').trim(),
    order: (w.order === 0 || w.order) ? Number(w.order) : null,
    world: (w.world || w.timeline || '').trim(),
    kind: (w.kind || '').trim(),
    pos: pickNum(w.pos, w.chrono),
    summary: (w.summary || '').trim(),
    author: (w.author || '').trim(),
    tags: Array.isArray(w.tags) ? w.tags.filter(Boolean) : String(w.tags || '').split(/[,、\s]+/).filter(Boolean),
    body: w.body || '',
    createdAt: w.createdAt || Date.now(),
    updatedAt: w.updatedAt || w.createdAt || Date.now()
  };
}

function pickNum(...vals) {
  for (const v of vals) if (v === 0 || (v != null && v !== '')) return Number(v);
  return null;
}

const KINDS = ['本編', '後日談', '番外編', '外伝'];

// 区分の並び順：本編 → 後日談 → 番外編 → 外伝 → 自分で付けた区分 → その他
function kindOrder(keys) {
  const known = KINDS.filter(k => keys.includes(k));
  const mine = keys.filter(k => !KINDS.includes(k) && k !== 'その他');
  const last = keys.includes('その他') ? ['その他'] : [];
  return [...known, ...mine, ...last];
}

const uid = () => 'w' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

/* ---------- 小道具 ---------- */
function esc(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function fmtDate(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}`;
}
function countChars(s) { return (s || '').replace(/\s/g, '').length; }
function fmtCount(n) { return n >= 10000 ? (n / 10000).toFixed(1) + '万字' : n + '字'; }

let toastTimer = null;
function toast(msg, undo) {
  const el = $('#toast');
  el.innerHTML = esc(msg) + (undo ? ' <button class="toast-undo">元に戻す</button>' : '');
  el.hidden = false;
  clearTimeout(toastTimer);
  if (undo) {
    $('.toast-undo', el).addEventListener('click', () => { el.hidden = true; undo(); });
  }
  toastTimer = setTimeout(() => { el.hidden = true; }, undo ? 10000 : 2600);
}

function hue(str) {
  let h = 0;
  for (const ch of String(str)) h = (h * 31 + ch.codePointAt(0)) % 360;
  return h;
}
// 背表紙の色。題名から決まるので、同じ本はいつも同じ色になる。
// 落ち着いた（くすんだ）色に収まるよう、彩度と明度の幅を絞ってある。
function spineTone(seed) {
  const gothic = shelfNow().theme === 'gothic';
  let hh, sat, lit, pale;

  if (gothic) {
    // 黒檀の棚：冷たく沈んだ色。七冊に一冊ほど、骨色の背表紙。
    const COLD = [206, 220, 238, 258, 282, 302, 346, 168];
    pale = hue(seed + '骨') % 7 === 0;
    hh = pale ? 36 + hue(seed + 'k') % 10 : COLD[hue(seed + 'c') % COLD.length];
    sat = pale ? 5 + hue(seed + 's') % 6 : 8 + hue(seed + 's') % 15;
    lit = pale ? 57 + hue(seed + 'l') % 8 : 13 + hue(seed + 'l') % 14;
  } else {
    // 古書の棚：暖かくくすんだ色。六冊に一冊ほど、生成りの背表紙。
    pale = hue(seed + '紙') % 6 === 0;
    hh = pale ? 32 + hue(seed + 'k') % 14 : hue(seed) % 360;
    sat = pale ? 15 + hue(seed + 's') % 11 : 15 + hue(seed + 's') % 19;
    lit = pale ? 70 + hue(seed + 'l') % 9 : 23 + hue(seed + 'l') % 19;
  }

  const light = lit >= 50;
  return {
    bg: `hsl(${hh} ${sat}% ${lit}%)`,
    fg: light ? 'rgba(38,30,24,.92)' : (gothic ? 'rgba(222,224,230,.92)' : 'rgba(238,226,200,.94)'),
    band: light
      ? (gothic ? 'rgba(78,78,86,.6)' : 'rgba(120,90,45,.55)')
      : (gothic ? 'rgba(196,200,210,.58)' : 'rgba(201,169,97,.62)')
  };
}

// 背表紙の天地に置く唐草飾り。題名から三種のうち一つが決まる。
const ORNAMENTS_CLASSIC = [
  // 菱形に葉を添えた飾り
  `<path d="M22 3.6 L26.6 9 L22 14.4 L17.4 9 Z"/>
   <circle cx="22" cy="9" r="1.5" fill="currentColor" stroke="none"/>
   <path d="M15.4 9 C12 9 10 6.6 7 9 C10 11.4 12 9 15.4 9"/>
   <path d="M28.6 9 C32 9 34 6.6 37 9 C34 11.4 32 9 28.6 9"/>
   <circle cx="4.6" cy="9" r="1.1" fill="currentColor" stroke="none"/>
   <circle cx="39.4" cy="9" r="1.1" fill="currentColor" stroke="none"/>`,
  // 木の葉（フルーロン）
  `<path d="M22 15.2 C22 11.4 18.2 10.4 18.2 7.2 C18.2 4.6 20.2 3.2 22 5.4 C23.8 3.2 25.8 4.6 25.8 7.2 C25.8 10.4 22 11.4 22 15.2"/>
   <path d="M15 9 H8.4"/><path d="M29 9 H35.6"/>
   <circle cx="6" cy="9" r="1.2" fill="currentColor" stroke="none"/>
   <circle cx="38" cy="9" r="1.2" fill="currentColor" stroke="none"/>`,
  // 波唐草
  `<path d="M6 9 C11 3.4 15 14.6 20 9"/>
   <path d="M24 9 C29 3.4 33 14.6 38 9"/>
   <circle cx="22" cy="9" r="1.6" fill="currentColor" stroke="none"/>
   <circle cx="22" cy="9" r="3.2"/>`
];

// 黒檀の棚の飾り。尖頭と菱を使った、硬く尖った意匠。
const ORNAMENTS_GOTHIC = [
  // 尖頭アーチと細い罫
  `<path d="M22 2.6 L27.4 10.4 V15.2 H16.6 V10.4 Z"/>
   <path d="M13.6 9 H7.4"/><path d="M30.4 9 H36.6"/>
   <path d="M5 7.4 V10.6"/><path d="M39 7.4 V10.6"/>`,
  // 菱の連なり
  `<path d="M22 4.2 L26.2 9 L22 13.8 L17.8 9 Z"/>
   <path d="M12.8 6.4 L15.4 9 L12.8 11.6 L10.2 9 Z"/>
   <path d="M31.2 6.4 L33.8 9 L31.2 11.6 L28.6 9 Z"/>
   <circle cx="22" cy="9" r="1.3" fill="currentColor" stroke="none"/>`,
  // 二連の尖頭
  `<path d="M16 15.2 V10.2 L19 6 L22 10.2 V15.2"/>
   <path d="M22 15.2 V10.2 L25 6 L28 10.2 V15.2"/>
   <path d="M11.6 15.2 H32.4"/>
   <circle cx="22" cy="3.8" r="1.2" fill="currentColor" stroke="none"/>`
];

function ornament(seed, flip) {
  const set = shelfNow().theme === 'gothic' ? ORNAMENTS_GOTHIC : ORNAMENTS_CLASSIC;
  const d = set[hue(seed + '飾') % set.length];
  return `<svg class="orn${flip ? ' flip' : ''}" viewBox="0 0 44 18" preserveAspectRatio="xMidYMid meet" aria-hidden="true"
    fill="none" stroke="currentColor" stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
}

// 背表紙一冊分。話数が多いほど厚く、高さは題名から少しずつ変える。
// 背の厚み。棚ごとに「揃える」か「話数で変える」かを選べる。
const EVEN_WIDTH = 44;            // 揃えたときの厚み（二話ぶんの背に合わせた）
function widthMode() {
  return shelfNow().width === 'count' ? 'count' : 'even';
}
function spineWidth(item) {
  if (widthMode() === 'even') return EVEN_WIDTH;
  return Math.round(Math.min(74, 27 + (item.count - 1) * 7 + Math.min(16, item.chars / 9000 * 16)));
}

function spineBook(item) {
  const t = spineTone(item.name);
  const thick = spineWidth(item);
  const high = (78 + (hue(item.name + '丈') % 6) * 4) / 100;   // 段の高さに対する割合
  const n = item.name.length;
  const size = n > 20 ? 10 : n > 16 ? 11 : n > 10 ? 12 : 13.5;
  return `
    <button class="spine-book" data-go="${item.href}" title="${esc(item.name)}"
      style="--w:${thick}px;--hf:${high};--bg:${t.bg};--fg:${t.fg};--band:${t.band}"
      aria-label="${esc(item.name)}${item.count > 1 ? '（全' + item.count + '話）' : ''}">
      <span class="spine">
        <span class="spine-head">
          ${ornament(item.name, false)}
          <span class="band"></span>
        </span>
        <span class="spine-mid">
          <span class="spine-ttl${n > 12 ? ' long' : ''}" style="font-size:${size}px">${esc(item.name)}</span>
        </span>
        <span class="spine-foot">
          <span class="band"></span>
          ${ornament(item.name, true)}
          ${item.count > 1 ? `<span class="spine-num">${item.count}</span>` : ''}
        </span>
      </span>
    </button>`;
}

function bookcaseOf(spines) {
  return '<div class="bookcase">' + spines.join('') + '</div>';
}

function spineColor(str, i) {
  const h = (hue(str) + i * 37) % 360;
  const palette = [
    'hsl(' + ((h % 40) + 10) + ' 42% 30%)',
    'hsl(' + ((h % 30) + 90) + ' 26% 27%)',
    'hsl(' + ((h % 20) + 350) + ' 38% 32%)',
    'hsl(' + ((h % 25) + 35) + ' 45% 38%)'
  ];
  return palette[(hue(str) + i) % palette.length];
}

/* ---------- 本文の組版 ---------- */
function renderBody(text) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let buf = [];

  const flush = () => {
    if (!buf.length) return;
    out.push('<p>' + buf.map(inline).join('<br>') + '</p>');
    buf = [];
  };

  for (const raw of lines) {
    const line = raw.trimEnd();
    if (!line.trim()) { flush(); continue; }
    let m;
    if ((m = line.match(/^\s{0,3}(#{1,6})\s+(.*)$/))) {
      flush();
      const tag = m[1].length <= 2 ? 'h3' : 'h4';
      out.push(`<${tag}>${inline(m[2])}</${tag}>`);
      continue;
    }
    if (/^\s*([-*_＊＝]\s*){3,}$/.test(line) || /^[＊*]{3}$/.test(line.trim())) {
      flush(); out.push('<hr>'); continue;
    }
    buf.push(line.replace(/^\s+/, ''));
  }
  flush();
  return out.join('\n') || '<p class="hint">（本文はまだありません）</p>';
}

function inline(s) {
  let t = esc(s);
  // 強調
  t = t.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  // 青空文庫式ルビ： ｜漢字《かんじ》 / 漢字《かんじ》
  t = t.replace(/[｜|]([^｜|《]{1,20})《([^》]{1,20})》/g, '<ruby>$1<rt>$2</rt></ruby>');
  t = t.replace(/([々一-鿿゠-ヿ぀-ゟ]{1,12})《([^》]{1,20})》/g, '<ruby>$1<rt>$2</rt></ruby>');
  return t;
}

/* ---------- 並び替え ---------- */
function sortInSeries(a, b) {
  const ao = a.order, bo = b.order;
  if (ao != null && bo != null && ao !== bo) return ao - bo;
  if (ao != null && bo == null) return -1;
  if (ao == null && bo != null) return 1;
  return a.createdAt - b.createdAt;
}
function posSort(a, b) {
  const av = a.pos != null ? a.pos : a.order;
  const bv = b.pos != null ? b.pos : b.order;
  if (av != null && bv != null && av !== bv) return av - bv;
  if (av != null && bv == null) return -1;
  if (av == null && bv != null) return 1;
  return a.createdAt - b.createdAt;
}
function groups() { return groupList(lib()); }

function groupList(list) {
  const map = new Map();
  const singles = [];
  for (const w of list) {
    if (w.series) {
      if (!map.has(w.series)) map.set(w.series, []);
      map.get(w.series).push(w);
    } else singles.push(w);
  }
  for (const arr of map.values()) arr.sort(sortInSeries);
  const series = Array.from(map.entries())
    .map(([name, works]) => ({ name, works, updatedAt: Math.max(...works.map(w => w.updatedAt)) }))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  singles.sort((a, b) => b.updatedAt - a.updatedAt);
  return { series, singles };
}

// 一つの叢書を「区分ごとの束」に分ける（本編・後日談・番外編…）
function worldSections(name) {
  const buckets = new Map();
  for (const w of lib()) {
    if (w.world !== name) continue;
    const k = w.kind || '本編';
    if (!buckets.has(k)) buckets.set(k, []);
    buckets.get(k).push(w);
  }
  for (const arr of buckets.values()) arr.sort(posSort);
  return kindOrder(Array.from(buckets.keys())).map(k => ({ kind: k, works: buckets.get(k) }));
}

// 区分の中を、連作ごとのまとまりに分ける。
// 離れて現れた同じ連作は、先に出たまとまりに合流させる。
function runsOf(list) {
  const runs = [];
  for (const w of list) {
    const key = w.series || '';
    const found = key ? runs.find(r => r.series === key) : null;
    if (found) { found.works.push(w); continue; }
    runs.push({ series: key, works: [w] });
  }
  return runs;
}

const foldKey = (world, series) => world + '␟' + series;
function isFolded(world, series) {
  return (state.settings.folded || []).includes(foldKey(world, series));
}
function toggleFold(world, series) {
  const key = foldKey(world, series);
  const list = state.settings.folded || (state.settings.folded = []);
  const i = list.indexOf(key);
  if (i >= 0) list.splice(i, 1); else list.push(key);
  save();
}

// 叢書の中を、本編から後日談へと通して読む並び
function worldSequence(name) {
  return worldSections(name).flatMap(sec => sec.works);
}

function worldGroups() {
  const names = [];
  const rest = [];
  for (const w of lib()) {
    if (w.world) { if (!names.includes(w.world)) names.push(w.world); }
    else rest.push(w);
  }
  const worlds = names
    .map(name => {
      const sections = worldSections(name);
      const works = sections.flatMap(sec => sec.works);
      return { name, sections, works, updatedAt: Math.max(...works.map(w => w.updatedAt)) };
    })
    .sort((a, b) => b.updatedAt - a.updatedAt);
  rest.sort((a, b) => b.updatedAt - a.updatedAt);
  return { worlds, rest };
}

function matches(w, q) {
  if (!q) return true;
  const hay = [w.title, w.series, w.world, w.kind, w.summary, w.author, w.tags.join(' '), w.body].join('\n').toLowerCase();
  return q.toLowerCase().split(/\s+/).filter(Boolean).every(t => hay.includes(t));
}

/* =============================================================
   画面
   ============================================================= */
const view = () => $('#view');

function route() {
  const h = location.hash.replace(/^#/, '');
  if (h.startsWith('/w/'))      return renderReader(decodeURIComponent(h.slice(3)));
  if (h.startsWith('/series/')) return renderSeries(decodeURIComponent(h.slice(8)));
  if (h.startsWith('/g/'))      return renderWorld(decodeURIComponent(h.slice(3)));
  if (h.startsWith('/edit/'))   return renderEditor(decodeURIComponent(h.slice(6)));
  if (h === '/new')             return renderEditor(null);
  if (h === '/archive')         return renderArchive();
  if (h === '/sound')           return Sound.renderPage(view());
  return renderShelf();
}

function go(path) { location.hash = path; }

/* ---------- 書架 ---------- */
function applyTheme() {
  document.body.dataset.theme = shelfNow().theme || 'classic';
}

// 棚の札。帳簿の見出し札のように並べる。
function shelfTabs() {
  return `
    <div class="shelf-tabs" role="tablist">
      ${state.shelves.map(sh => {
        const n = state.works.filter(w => w.shelf === sh.id).length;
        return `<button class="shelf-tab" role="tab" data-shelf="${esc(sh.id)}" aria-selected="${sh.id === state.current}">
          <span class="tab-name">${esc(sh.name)}</span><span class="tab-n">${n}</span>
        </button>`;
      }).join('')}
      <button class="shelf-tab setup" id="shelf-setup" title="棚の設え" aria-label="棚の設え">設　え</button>
    </div>`;
}

function bindTabs() {
  $$('[data-shelf]').forEach(b => b.addEventListener('click', () => {
    if (b.dataset.shelf === state.current) return;
    state.current = b.dataset.shelf;
    save();
    applyTheme();
    go('/');
    render();
  }));
  const st = $('#shelf-setup');
  if (st) st.addEventListener('click', shelfDialog);
}

function shelfDialog() {
  const sh = shelfNow();
  const count = state.works.filter(w => w.shelf === sh.id).length;
  const el = dialog(`
    <h3>棚 の 設 え</h3>
    <p>いま開いているのは「${esc(sh.name)}」の棚です（${count} 冊）。棚ごとに、名も装いも別に持てます。</p>
    <div class="field">
      <label for="sh-name">棚 の 名</label>
      <input id="sh-name" value="${esc(sh.name)}" maxlength="12" autocomplete="off" spellcheck="false">
    </div>
    <div class="field">
      <label>背 の 厚 み</label>
      <div class="opt-row">
        <button class="chip" data-width="even" aria-pressed="${widthMode() === 'even'}">揃える</button>
        <button class="chip" data-width="count" aria-pressed="${widthMode() === 'count'}">話数で変える</button>
      </div>
      <span class="hint">揃えると、何話の連作でも同じ厚みで並びます。話数は背の足元の数字で分かります。</span>
    </div>
    <div class="field">
      <label>装　い</label>
      <div class="opt-row">
        ${THEMES.map(t => `<button class="chip" data-theme="${t.key}" aria-pressed="${sh.theme === t.key}">${t.name}</button>`).join('')}
      </div>
      <span class="hint" id="sh-note">${esc(themeOf(sh.theme).note)}　·　本の背の色も、天地の飾りも、棚の装いに合わせて変わります。</span>
    </div>
    <div class="form-actions">
      <button class="btn primary" id="sh-ok">決める</button>
      <button class="btn" id="sh-add">棚を増やす</button>
      <span class="spacer"></span>
      ${state.shelves.length > 1 ? '<button class="btn danger" id="sh-del">この棚を捨てる</button>' : ''}
    </div>`);

  $$('[data-width]', el).forEach(b => b.addEventListener('click', () => {
    sh.width = b.dataset.width;
    save();
    $$('[data-width]', el).forEach(x => x.setAttribute('aria-pressed', String(x.dataset.width === widthMode())));
    if (location.hash === '#/' || location.hash === '') renderShelf();
  }));

  $$('[data-theme]', el).forEach(b => b.addEventListener('click', () => {
    sh.theme = b.dataset.theme;
    save();
    applyTheme();
    $$('[data-theme]', el).forEach(x => x.setAttribute('aria-pressed', String(x.dataset.theme === sh.theme)));
    $('#sh-note', el).textContent = themeOf(sh.theme).note + '　·　本の背の色も、天地の飾りも、棚の装いに合わせて変わります。';
    if (location.hash === '#/' || location.hash === '') renderShelf();
  }));

  $('#sh-ok', el).addEventListener('click', () => {
    const name = $('#sh-name', el).value.trim();
    if (name) sh.name = name.slice(0, 12);
    save();
    closeDialog();
    render();
  });

  $('#sh-add', el).addEventListener('click', () => {
    closeDialog();
    promptDialog({
      title: '棚を建てる',
      desc: '新しい棚を建てます。連作も単巻も叢書も、棚ごとに別々に並びます。',
      label: '棚 の 名',
      value: '',
      hint: '短い名が札に収まります（十二字まで）。',
      okText: '建てる',
      onOk: name => {
        const sh2 = {
          id: 'sh' + Date.now().toString(36),
          name: (name || '新しい棚').slice(0, 12),
          theme: THEMES[state.shelves.length % THEMES.length].key
        };
        state.shelves.push(sh2);
        state.current = sh2.id;
        save();
        closeDialog();
        applyTheme();
        toast('「' + sh2.name + '」の棚を建てました');
        go('/');
        render();
      }
    });
  });

  const del = $('#sh-del', el);
  if (del) del.addEventListener('click', () => {
    const other = state.shelves.find(x => x.id !== sh.id);
    confirmDialog('この棚を捨てますか',
      count ? `「${sh.name}」の棚を取り除きます。中の ${count} 冊は「${other.name}」の棚へ移します。`
            : `「${sh.name}」の棚を取り除きます。`,
      () => {
        for (const w of state.works) if (w.shelf === sh.id) w.shelf = other.id;
        state.shelves = state.shelves.filter(x => x.id !== sh.id);
        state.current = other.id;
        save();
        applyTheme();
        toast('棚を捨てました');
        go('/');
        render();
      });
  });
}

// 連作や叢書を、まるごと別の棚へ
function moveDialog(works, label) {
  const others = state.shelves.filter(sh => sh.id !== state.current);
  if (!others.length) return toast('ほかに棚がありません');
  const el = dialog(`
    <h3>別の棚へ移す</h3>
    <p>「${esc(label)}」の <strong>${works.length} 編</strong>を、まるごと別の棚へ移します。中身はそのままです。</p>
    <div class="opt-row">
      ${others.map(sh => `<button class="btn" data-to="${esc(sh.id)}">「${esc(sh.name)}」の棚へ</button>`).join('')}
    </div>
    <div class="form-actions"><button class="btn ghost" data-close>やめる</button></div>`);
  $$('[data-to]', el).forEach(b => b.addEventListener('click', () => {
    for (const w of works) w.shelf = b.dataset.to;
    save();
    closeDialog();
    toast(works.length + ' 編を移しました');
    go('/');
    render();
  }));
}

function renderShelf() {
  const v = view();
  updateStat();

  if (query) return renderSearch();

  if (!lib().length) {
    v.innerHTML = `
      ${shelfTabs()}
      <div class="empty">
        <div class="mark">❦</div>
        <h2>棚はまだ空のままです</h2>
        <p>「＋ 収蔵する」から作品を納めてください。<br>
        Claude との会話で書いた小説は、そのまま貼り付けて取り込めます。<br>
        いちど収めた本は、この端末の中で電波がなくても読めます。</p>
        <div class="form-actions" style="justify-content:center;margin-top:22px">
          <button class="btn primary" onclick="location.hash='/new'">最初の一冊を納める</button>
          <button class="btn ghost" onclick="location.hash='/archive'">書庫（取り込み・書き出し）</button>
        </div>
      </div>`;
    bindTabs();
    return;
  }

  const mode = state.settings.shelfMode === 'world' ? 'world' : 'series';
  const look = state.settings.shelfLook === 'card' ? 'card' : 'spine';
  const shelve = (items, cards) => look === 'spine' ? bookcaseOf(items.map(spineBook)) : shelfOf(cards);

  let html = shelfTabs() + `
    <div class="shelf-modes">
      <span class="modes-label">棚の並べ方</span>
      <button class="chip" data-mode="series" aria-pressed="${mode === 'series'}">連作・単巻</button>
      <button class="chip" data-mode="world" aria-pressed="${mode === 'world'}">叢書（まとまり）</button>
      <span class="modes-label modes-gap">見た目</span>
      <button class="chip" data-look="spine" aria-pressed="${look === 'spine'}">背表紙</button>
      <button class="chip" data-look="card" aria-pressed="${look === 'card'}">目録札</button>
    </div>`;

  if (mode === 'world') {
    const { worlds, rest } = worldGroups();
    if (worlds.length) {
      html += sectionHead('叢 書 の 棚', worlds.length + ' collections');
      html += shelve(worlds.map(t => ({
        name: t.name, count: t.works.length, href: '/g/' + encodeURIComponent(t.name),
        chars: t.works.reduce((n, w) => n + countChars(w.body), 0)
      })), worlds.map(worldCard));
    } else {
      html += `<div class="section-head"><h2>叢 書 の 棚</h2><span class="count">まだ一つも</span></div>
        <p class="note">蔵書を開いて「手を入れる」から、<strong>叢書（まとまり）</strong>に同じ名前を入れると、
        連作をまたいで一つの叢書にまとまります。本編の物語と、そのあとの村の話や、増えていったお祭りの話——
        離れた場所で起きる後日談も、同じ名前を入れておけば一つの棚に揃います。<br>
        <strong>区分</strong>に「本編」「後日談」「番外編」などを入れておくと、叢書の中がその見出しで分かれます
        （空欄なら本編として扱います）。</p>`;
    }
    if (rest.length) {
      const loose = groupList(rest);
      html += sectionHead('叢書に入れていない蔵書', (loose.series.length + loose.singles.length) + ' volumes');
      html += shelve(
        [...loose.series.map(seriesItem), ...loose.singles.map(singleItem)],
        [...loose.series.map(seriesCard), ...loose.singles.map(w => workCard(w))]);
    }
  } else {
    const { series, singles } = groups();
    if (series.length) {
      html += sectionHead('連 作 の 棚', series.length + ' series');
      html += shelve(series.map(seriesItem), series.map(seriesCard));
    }
    if (singles.length) {
      html += sectionHead('単 巻 の 棚', singles.length + ' volumes');
      html += shelve(singles.map(singleItem), singles.map(w => workCard(w)));
    }
  }
  v.innerHTML = html;
  bindCards();
  bindModes();
  bindTabs();
}

function seriesItem(t) {
  return {
    name: t.name, count: t.works.length, href: '/series/' + encodeURIComponent(t.name),
    chars: t.works.reduce((n, w) => n + countChars(w.body), 0)
  };
}

function singleItem(w) {
  return { name: w.title, count: 1, href: '/w/' + encodeURIComponent(w.id), chars: countChars(w.body) };
}

function sectionHead(title, count) {
  return `<div class="section-head"><h2>${title}</h2><span class="count">${count}</span></div>`;
}
function shelfOf(cards) {
  return '<div class="shelf">' + cards.join('') + '</div><div class="shelf-board"></div>';
}
function bindModes() {
  $$('[data-mode]').forEach(b => b.addEventListener('click', () => {
    state.settings.shelfMode = b.dataset.mode;
    save();
    renderShelf();
  }));
  $$('[data-look]').forEach(b => b.addEventListener('click', () => {
    state.settings.shelfLook = b.dataset.look;
    save();
    renderShelf();
  }));
}

function seriesCard(s) {
  const spines = s.works.slice(0, 12).map((w, i) =>
    `<span class="spine" style="height:${26 + (hue(w.title) % 18)}px;background:${spineColor(s.name, i)}"></span>`).join('');
  const summary = s.works.find(w => w.summary)?.summary || '';
  return `
    <button class="card series" data-go="/series/${encodeURIComponent(s.name)}">
      <span class="card-kicker">series &middot; 全${s.works.length}話</span>
      <span class="card-title">${esc(s.name)}</span>
      <span class="spines" aria-hidden="true">${spines}</span>
      ${summary ? `<span class="card-summary">${esc(summary)}</span>` : ''}
      <span class="card-meta"><span>最終更新 ${fmtDate(s.updatedAt)}</span><span>${fmtCount(s.works.reduce((n, w) => n + countChars(w.body), 0))}</span></span>
    </button>`;
}

function worldCard(t) {
  const rows = t.sections.map(sec => `
    <span><span class="pos">${esc(sec.kind)}</span><span class="nm">${esc(sec.works[0].title)}${sec.works.length > 1 ? ' ほか' + (sec.works.length - 1) + '編' : ''}</span></span>`).join('');
  return `
    <button class="card omnibus" data-go="/g/${encodeURIComponent(t.name)}">
      <span class="card-kicker">collection &middot; 全${t.works.length}編</span>
      <span class="card-title">${esc(t.name)}</span>
      <span class="chrono-mini">${rows}</span>
      <span class="card-meta"><span>最終更新 ${fmtDate(t.updatedAt)}</span><span>${fmtCount(t.works.reduce((n, w) => n + countChars(w.body), 0))}</span></span>
    </button>`;
}

function workCard(w, kicker) {
  return `
    <button class="card" data-go="/w/${encodeURIComponent(w.id)}">
      <span class="card-kicker">${esc(kicker || (w.series ? w.series : '単巻'))}</span>
      <span class="card-title">${esc(w.title)}</span>
      ${w.summary ? `<span class="card-summary">${esc(w.summary)}</span>` : ''}
      <span class="card-meta">
        <span>${fmtDate(w.updatedAt)}</span>
        <span>${fmtCount(countChars(w.body))}</span>
        ${w.tags.slice(0, 3).map(t => `<span class="tag">${esc(t)}</span>`).join('')}
      </span>
    </button>`;
}

function bindCards() {
  $$('[data-go]').forEach(el => el.addEventListener('click', () => go(el.dataset.go)));
}

function renderSearch() {
  const hits = lib().filter(w => matches(w, query))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const elsewhere = state.shelves
    .filter(sh => sh.id !== state.current)
    .map(sh => ({ sh, n: state.works.filter(w => w.shelf === sh.id && matches(w, query)).length }))
    .filter(x => x.n);

  view().innerHTML = `
    ${shelfTabs()}
    <div class="section-head">
      <h2>検 索 目 録</h2>
      <span class="count">${esc(shelfNow().name)}　·　「${esc(query)}」に ${hits.length} 件</span>
    </div>
    ${hits.length
      ? '<div class="shelf">' + hits.map(w => workCard(w)).join('') + '</div><div class="shelf-board"></div>'
      : '<div class="empty"><div class="mark">❦</div><h2>この棚には見当たりません</h2></div>'}
    ${elsewhere.length ? `
      <p class="note">ほかの棚にも見つかりました。
        ${elsewhere.map(o => `<button class="chip" data-shelf="${esc(o.sh.id)}">${esc(o.sh.name)}　${o.n} 件</button>`).join('　')}
      </p>` : ''}`;
  bindCards();
  bindTabs();
}

/* ---------- シリーズ（目次） ---------- */
function renderSeries(name) {
  const works = lib().filter(w => w.series === name).sort(sortInSeries);
  if (!works.length) return go('/');
  const total = works.reduce((n, w) => n + countChars(w.body), 0);
  const lede = works.find(w => w.summary)?.summary || '';
  const mark = markOf('s', name);

  view().innerHTML = `
    <div class="breadcrumb"><button data-go="/">書架</button> ／ 連作</div>
    <div class="plate">
      <div class="stamp">蔵書<br>SERIES</div>
      <h1>${esc(name)}</h1>
      ${lede ? `<p class="lede">${esc(lede)}</p>` : ''}
      <p class="meta">全 ${works.length} 話 &middot; ${fmtCount(total)} &middot; 最終更新 ${fmtDate(Math.max(...works.map(w => w.updatedAt)))}</p>
      ${shioriLine(mark)}
    </div>
    <div class="section-head"><h2>目 次</h2><span class="count">contents</span></div>
    <ul class="toc">
      ${works.map((w, i) => `
        <li class="${w.id === mark ? 'marked' : ''}"><button data-go="/w/${encodeURIComponent(w.id)}">
          ${w.id === mark ? '<span class="shiori" aria-label="栞"></span>' : ''}
          <span class="num">${w.order != null ? '第' + w.order + '話' : String(i + 1).padStart(2, '0')}</span>
          <span class="ttl">${esc(w.title)}</span>
          <span class="sub">${fmtCount(countChars(w.body))}</span>
        </button></li>`).join('')}
    </ul>
    <div class="form-actions" style="margin-top:22px">
      <button class="btn" onclick="location.hash='/new'">この連作に続きを納める</button>
      <button class="btn ghost" id="rename-series">連作名を改める</button>
      <button class="btn ghost" id="to-world">叢書に入れる</button>
      ${state.shelves.length > 1 ? '<button class="btn ghost" id="to-shelf">別の棚へ移す</button>' : ''}
      <button class="btn ghost" id="share-series">この連作を共有URLにする</button>
      <span class="spacer"></span>
      <button class="btn danger" id="drop-series">この連作を除籍</button>
    </div>`;
  bindCards();
  $('#rename-series').addEventListener('click', () => renameGroup('series', name));
  if ($('#to-shelf')) $('#to-shelf').addEventListener('click', () => moveDialog(works, name));
  $('#to-world').addEventListener('click', () => assignWorld(name));
  $('#share-series').addEventListener('click', () => shareDialog(works, name));
  $('#drop-series').addEventListener('click', () => removeGroup(works, name, '連作'));
  restoreMark(mark);
}

/* ---------- 叢書（まとまり） ---------- */
function renderWorld(name) {
  const sections = worldSections(name);
  const works = sections.flatMap(sec => sec.works);
  if (!works.length) return go('/');
  const total = works.reduce((n, w) => n + countChars(w.body), 0);
  const lede = works.find(w => w.summary)?.summary || '';
  const mark = markOf('g', name);

  view().innerHTML = `
    <div class="breadcrumb"><button data-go="/">書架</button> ／ 叢書</div>
    <div class="plate">
      <div class="stamp">叢書<br>COLLECTION</div>
      <h1>${esc(name)}</h1>
      ${lede ? `<p class="lede">${esc(lede)}</p>` : ''}
      <p class="meta">全 ${works.length} 編 &middot; ${sections.map(sec => esc(sec.kind) + ' ' + sec.works.length).join(' ／ ')} &middot; ${fmtCount(total)}</p>
      ${shioriLine(mark)}
    </div>
    ${sections.map(sec => {
      const runs = runsOf(sec.works);
      const sets = runs.filter(r => r.series && r.works.length > 1).length;
      return `
      <div class="section-head sub">
        <h2>${esc(sec.kind)}</h2>
        <span class="count">${sec.works.length} 編${sets ? '（連作 ' + sets + '）' : ''}</span>
      </div>
      ${runs.map(run => run.series && run.works.length > 1
        ? runBlock(name, run, mark)
        : `<ul class="toc">${run.works.map(w => tocRow(w, w.series ? esc(w.series) : '単巻', w.id === mark)).join('')}</ul>`
      ).join('')}`;
    }).join('')}
    <div class="form-actions" style="margin-top:24px">
      <button class="btn" onclick="location.hash='/new'">この叢書に一編を加える</button>
      <button class="btn ghost" id="rename-world">叢書名を改める</button>
      ${state.shelves.length > 1 ? '<button class="btn ghost" id="to-shelf-w">別の棚へ移す</button>' : ''}
      <button class="btn ghost" id="share-world">この叢書を共有URLにする</button>
      <span class="spacer"></span>
      <button class="btn danger" id="drop-world">この叢書を除籍</button>
    </div>`;
  bindCards();
  $$('[data-fold]').forEach(b => b.addEventListener('click', () => {
    toggleFold(name, b.dataset.fold);
    renderWorld(name);
  }));
  $('#rename-world').addEventListener('click', () => renameGroup('world', name));
  if ($('#to-shelf-w')) $('#to-shelf-w').addEventListener('click', () => moveDialog(works, name));
  $('#share-world').addEventListener('click', () => shareDialog(works, name));
  $('#drop-world').addEventListener('click', () => removeGroup(works, name, '叢書'));
  restoreMark(mark);
}

// 連作ひとまとまり（折り畳める）
function runBlock(world, run, mark) {
  const folded = isFolded(world, run.series);
  const chars = run.works.reduce((n, w) => n + countChars(w.body), 0);
  const holds = mark && run.works.some(w => w.id === mark);
  return `
    <div class="run" data-folded="${folded}" ${holds ? 'data-holds="' + esc(mark) + '"' : ''}>
      <button class="run-head${holds && folded ? ' marked' : ''}" data-fold="${esc(run.series)}" aria-expanded="${!folded}">
        ${holds && folded ? '<span class="shiori" aria-label="栞"></span>' : ''}
        <span class="run-name">${esc(run.series)}</span>
        <span class="run-count">連作 全${run.works.length}話 &middot; ${fmtCount(chars)}</span>
        <span class="run-mark" aria-hidden="true">${folded ? '＋' : '−'}</span>
      </button>
      <ul class="toc">${run.works.map(w => tocRow(w, null, w.id === mark)).join('')}</ul>
    </div>`;
}

// 目次の一行
function tocRow(w, label, marked) {
  return `
    <li class="${marked ? 'marked' : ''}"><button data-go="/w/${encodeURIComponent(w.id)}">
      ${marked ? '<span class="shiori" aria-label="栞"></span>' : ''}
      <span class="num">${w.order != null ? '第' + w.order + '話' : (w.pos != null ? esc(String(w.pos)) : '—')}</span>
      <span class="stack-t">
        <span class="ttl">${esc(w.title)}</span>
        <span class="sub-inline">${label ? label + ' &middot; ' : ''}${fmtCount(countChars(w.body))}</span>
      </span>
    </button></li>`;
}

/* ---------- 栞 ----------
   連作・叢書ごとに、最後に開いた話を覚えておく。
   その話から戻ってきたときは、そこまで送り直す。 */
function markKey(kind, name) { return kind + '|' + state.current + '|' + name; }
function markOf(kind, name) { return (state.settings.marks || {})[markKey(kind, name)] || ''; }
function setMark(w) {
  const m = state.settings.marks || (state.settings.marks = {});
  if (w.series) m[markKey('s', w.series)] = w.id;
  if (w.world) m[markKey('g', w.world)] = w.id;
  if (w.series || w.world) save();
}

// 読んでいた話のところへ戻す（その話から来たときだけ）
function restoreMark(id) {
  if (!id || !cameFrom.startsWith('#/w/')) return;
  cameFrom = '';
  const btn = $(`.toc [data-go="/w/${encodeURIComponent(id)}"]`);   // 栞の札ではなく、目次の行へ
  let target = btn ? btn.closest('li') : null;
  // 畳まれた連作の中なら、その連作の見出しへ
  if (target && target.offsetParent === null) {
    const run = $(`.run[data-holds="${CSS.escape(id)}"]`);
    target = run ? run.querySelector('.run-head') : null;
  }
  if (!target) return;
  // 描画を待つと、遅い端末で元の位置が見えてしまう。その場で送る。
  target.scrollIntoView({ block: 'center' });
  target.classList.add('flash');
  setTimeout(() => target.classList.remove('flash'), 1600);
}

// 栞の札（その話へ飛べる）
function shioriLine(id) {
  const w = state.works.find(x => x.id === id);
  if (!w) return '';
  return `<p class="meta shiori-line">
    <span class="shiori mini" aria-hidden="true"></span>
    <button data-go="/w/${encodeURIComponent(w.id)}">栞　${esc(w.title)}</button>
  </p>`;
}

// 頭の帯の「← 叢書名」。読んでいる途中でも、開いた元の目次へ戻れる。
function showBack(kind, name) {
  const b = $('#btn-back');
  b.hidden = !name;
  if (!name) return;
  b.textContent = '← ' + name;
  b.title = name + 'に戻る';
  b.setAttribute('aria-label', name + 'に戻る');
  b.dataset.to = (kind === 'g' ? '/g/' : '/series/') + encodeURIComponent(name);
}

/* ---------- 閲覧 ---------- */
function renderReader(id) {
  const w = state.works.find(x => x.id === id);
  if (!w) return go('/');
  if (w.shelf !== state.current) { state.current = w.shelf; save(); applyTheme(); }
  setMark(w);                                   // ここまで読んだ、と栞を挟む

  // 来た道を覚えておく。叢書から入ったなら、叢書へ戻す。
  const fg = cameFrom.match(/^#\/g\/(.+)$/), fs = cameFrom.match(/^#\/series\/(.+)$/);
  if (fg) fromGroup = { kind: 'g', name: decodeURIComponent(fg[1]) };
  else if (fs) fromGroup = { kind: 's', name: decodeURIComponent(fs[1]) };
  if (fromGroup && !(fromGroup.kind === 'g' ? w.world === fromGroup.name : w.series === fromGroup.name)) {
    fromGroup = null;                           // 別のまとまりに移ったら忘れる
  }

  const useWorld = fromGroup ? fromGroup.kind === 'g' : (state.settings.shelfMode === 'world' && w.world);
  const sib = useWorld
    ? worldSequence(w.world)
    : (w.series ? lib().filter(x => x.series === w.series).sort(sortInSeries) : [w]);
  const idx = sib.findIndex(x => x.id === w.id);
  const prev = sib[idx - 1], next = sib[idx + 1];
  const t = state.settings.tategaki;
  showBack(useWorld ? 'g' : 's', useWorld ? w.world : w.series);

  view().innerHTML = `
    <div class="breadcrumb">
      <button data-go="/">書架</button> ／
      ${useWorld
        ? `<button data-go="/g/${encodeURIComponent(w.world)}">${esc(w.world)}</button> ／ `
        : (w.series ? `<button data-go="/series/${encodeURIComponent(w.series)}">${esc(w.series)}</button> ／ ` : '')}
      閲覧
    </div>
    <div class="reader-bar">
      <button class="chip" id="tate" aria-pressed="${t}">縦書き</button>
      <button class="chip" id="smaller">小</button>
      <button class="chip" id="bigger">大</button>
      ${w.world ? `<button class="chip" data-go="/g/${encodeURIComponent(w.world)}">叢書：${esc(w.world)}${w.kind ? '（' + esc(w.kind) + '）' : ''}</button>` : ''}
      <span class="spacer"></span>
      <button class="chip" data-go="/edit/${encodeURIComponent(w.id)}">手を入れる</button>
      <button class="chip" id="share-one">共有URL</button>
    </div>
    <article class="paper">
      ${w.series ? `<div class="byline">${esc(w.series)}${w.order != null ? ' ・ 第' + w.order + '話' : ''}</div>` : ''}
      <h1 class="title">${esc(w.title)}</h1>
      <div class="byline">${w.author ? esc(w.author) + ' &middot; ' : ''}${fmtDate(w.updatedAt)} &middot; ${fmtCount(countChars(w.body))}</div>
      ${w.summary ? `<div class="divider"></div><p class="card-summary" style="-webkit-line-clamp:99;font-size:14px">${esc(w.summary)}</p>` : ''}
      <div class="divider"></div>
      <div class="body ${t ? 'tategaki' : ''}" id="bodyEl" style="--reading-size:${state.settings.size}px">${renderBody(w.body)}</div>
    </article>
    <div class="form-actions" style="margin-top:20px">
      ${prev ? `<button class="btn ghost" data-go="/w/${encodeURIComponent(prev.id)}">◀ ${esc(prev.title)}</button>` : ''}
      <span class="spacer"></span>
      ${next ? `<button class="btn ghost" data-go="/w/${encodeURIComponent(next.id)}">${esc(next.title)} ▶</button>` : ''}
    </div>`;
  bindCards();

  $('#tate').addEventListener('click', () => {
    state.settings.tategaki = !state.settings.tategaki; save(); renderReader(id);
  });
  $('#bigger').addEventListener('click', () => {
    state.settings.size = Math.min(28, state.settings.size + 1); save();
    $('#bodyEl').style.setProperty('--reading-size', state.settings.size + 'px');
  });
  $('#smaller').addEventListener('click', () => {
    state.settings.size = Math.max(12, state.settings.size - 1); save();
    $('#bodyEl').style.setProperty('--reading-size', state.settings.size + 'px');
  });
  $('#share-one').addEventListener('click', () => shareDialog([w], w.title));

  const b = $('#bodyEl');
  if (state.settings.tategaki) {
    b.scrollLeft = b.scrollWidth;
    // 縦書きでは、縦のホイール操作をそのまま行送りに変える
    b.addEventListener('wheel', ev => {
      if (Math.abs(ev.deltaY) <= Math.abs(ev.deltaX)) return;
      ev.preventDefault();
      b.scrollLeft -= ev.deltaY;
    }, { passive: false });
  }
  window.scrollTo(0, 0);
}

/* ---------- 編集 ---------- */
function renderEditor(id) {
  const w = id ? state.works.find(x => x.id === id) : null;
  if (id && !w) return go('/');
  if (w && w.shelf !== state.current) { state.current = w.shelf; save(); applyTheme(); }
  const seriesNames = Array.from(new Set(lib().map(x => x.series).filter(Boolean)));
  const worldNames = Array.from(new Set(lib().flatMap(x => [x.world, x.series]).filter(Boolean)));
  const kindNames = Array.from(new Set([...KINDS, ...lib().map(x => x.kind).filter(Boolean)]));

  view().innerHTML = `
    <div class="breadcrumb"><button data-go="/">書架</button> ／ ${w ? '改訂' : '収蔵'}</div>
    <div class="plate">
      <div class="stamp">${w ? '改訂<br>REVISED' : '受入<br>ACCESSION'}</div>
      <h1>${w ? '蔵書に手を入れる' : '新しい蔵書を納める'}</h1>
      <p class="meta">題名と本文だけでも構いません。あらすじと連作名を入れておくと、棚がきれいに揃います。</p>
    </div>
    <form class="form" id="f">
      <div class="field">
        <label for="f-title">題　名</label>
        <input id="f-title" value="${esc(w?.title || '')}" placeholder="例：灯台守の最後の手紙" required>
      </div>
      <div class="row2">
        <div class="field">
          <label for="f-series">連作名（シリーズ）</label>
          <input id="f-series" list="series-list" value="${esc(w?.series || '')}" placeholder="単発ならば空欄のまま">
          <datalist id="series-list">${seriesNames.map(n => `<option value="${esc(n)}">`).join('')}</datalist>
        </div>
        <div class="field">
          <label for="f-order">連作内の順番（第◯話）</label>
          <input id="f-order" type="number" inputmode="numeric" value="${w?.order ?? ''}" placeholder="1">
        </div>
      </div>
      <div class="row2">
        <div class="field">
          <label for="f-world">叢書（まとまり）</label>
          <input id="f-world" list="world-list" value="${esc(w?.world || '')}" placeholder="本編も後日談もまとめる名前">
          <datalist id="world-list">${worldNames.map(n => `<option value="${esc(n)}">`).join('')}</datalist>
          <span class="hint">本編と、そのあとの後日談や日常の話に同じ名前を入れると、一つの棚にまとまります。</span>
        </div>
        <div class="field">
          <label for="f-kind">区　分</label>
          <input id="f-kind" list="kind-list" value="${esc(w?.kind || '')}" placeholder="本編／後日談／番外編…">
          <datalist id="kind-list">${kindNames.map(n => `<option value="${esc(n)}">`).join('')}</datalist>
          <span class="hint">叢書の中の見出しになります。空欄なら「本編」として扱います。</span>
        </div>
      </div>
      <div class="field">
        <label for="f-pos">叢書の中での並び順（任意）</label>
        <input id="f-pos" type="number" step="0.1" inputmode="decimal" value="${w?.pos ?? ''}" placeholder="1">
        <span class="hint">同じ区分の中での順番。空欄なら連作内の順番、それも無ければ収めた順に並びます。</span>
      </div>
      <div class="field">
        <label for="f-summary">あ ら す じ</label>
        <textarea id="f-summary" rows="3" placeholder="棚に並んだときに見える紹介文">${esc(w?.summary || '')}</textarea>
      </div>
      <div class="row2">
        <div class="field">
          <label for="f-shelf">納める棚</label>
          <select id="f-shelf">
            ${state.shelves.map(sh => `<option value="${esc(sh.id)}" ${((w?.shelf) || state.current) === sh.id ? 'selected' : ''}>${esc(sh.name)}</option>`).join('')}
          </select>
        </div>
        <div class="field">
          <label for="f-author">著者・筆名</label>
          <input id="f-author" value="${esc(w?.author || '')}" placeholder="任意">
        </div>
        <div class="field">
          <label for="f-tags">分類票（タグ）</label>
          <input id="f-tags" value="${esc((w?.tags || []).join('、'))}" placeholder="幻想、書簡体、短編">
        </div>
      </div>
      <div class="field">
        <label for="f-body">本　文</label>
        <textarea id="f-body" rows="18" placeholder="ここに本文を貼り付けます。&#10;&#10;空行で段落、# で見出し、漢字《かんじ》でルビが振れます。">${esc(w?.body || '')}</textarea>
        <span class="hint">空行＝段落／「#」「##」＝見出し／「---」＝区切り／「漢字《かんじ》」＝ルビ／「**強調**」＝強調</span>
      </div>
      <div class="form-actions">
        <button type="submit" class="btn primary">${w ? '改訂して納める' : '書架に納める'}</button>
        <button type="button" class="btn ghost" data-go="${w ? '/w/' + encodeURIComponent(w.id) : '/'}">やめる</button>
        <span class="spacer"></span>
        ${w ? '<button type="button" class="btn danger" id="del">除　籍</button>' : ''}
      </div>
    </form>`;
  bindCards();

  $('#f').addEventListener('submit', e => {
    e.preventDefault();
    const orderRaw = $('#f-order').value.trim();
    const posRaw = $('#f-pos').value.trim();
    const data = {
      id: w?.id,
      title: $('#f-title').value.trim() || '無題',
      series: $('#f-series').value.trim(),
      order: orderRaw === '' ? null : Number(orderRaw),
      world: $('#f-world').value.trim(),
      kind: $('#f-kind').value.trim(),
      pos: posRaw === '' ? null : Number(posRaw),
      summary: $('#f-summary').value.trim(),
      author: $('#f-author').value.trim(),
      tags: $('#f-tags').value.split(/[,、\s]+/).filter(Boolean),
      body: $('#f-body').value,
      shelf: $('#f-shelf').value || w?.shelf || state.current,
      createdAt: w?.createdAt,
      updatedAt: Date.now()
    };
    const rec = normalize(data);
    if (w) state.works[state.works.findIndex(x => x.id === w.id)] = rec;
    else state.works.push(rec);
    save();
    toast(w ? '改訂しました' : '書架に納めました');
    go('/w/' + encodeURIComponent(rec.id));
  });

  if (w) $('#del').addEventListener('click', () => {
    confirmDialog('この蔵書を除籍しますか', `「${w.title}」を書架から取り除きます。取り消せません。`, () => {
      state.works = state.works.filter(x => x.id !== w.id);
      save(); toast('除籍しました'); go('/');
    });
  });
}

/* =============================================================
   書庫（取り込み・書き出し・共有）
   ============================================================= */
function renderArchive() {
  const { series, singles } = groups();
  view().innerHTML = `
    <div class="breadcrumb"><button data-go="/">書架</button> ／ 書庫</div>
    <div class="plate">
      <div class="stamp">書庫<br>ARCHIVE</div>
      <h1>書　庫</h1>
      <p class="meta">蔵書 ${state.works.length} 冊 &middot; 総計 ${fmtCount(state.works.reduce((n, w) => n + countChars(w.body), 0))}<br>
      ${state.shelves.map(sh => esc(sh.name) + ' ' + state.works.filter(w => w.shelf === sh.id).length + ' 冊').join('　／　')}</p>
    </div>
    <div class="stack">
      <div class="panel">
        <h3>取 り 込 み</h3>
        <p>Claude との会話で書いた小説を、そのまま貼り付けてください。本文でも、書き出したJSONでも、共有URLでも受け付けます。</p>
        <div class="btnrow">
          <button class="btn primary" id="imp-paste">貼り付けて取り込む</button>
          <button class="btn" id="imp-file">JSONファイルから取り込む</button>
        </div>
      </div>
      <div class="panel">
        <h3>書 き 出 し</h3>
        <p>書架ごとJSONに保存しておけば、別の端末や新しいブラウザでも同じ棚を組み直せます。</p>
        <div class="btnrow">
          <button class="btn" id="exp-json">JSONで保存する</button>
          <button class="btn" id="exp-url">書架まるごとの共有URLを作る</button>
        </div>
      </div>
      <div class="panel">
        <h3>Claude に 渡 す 覚 書</h3>
        <p>下の文をチャットに貼っておくと、Claude がこの書架に取り込める形で小説を書き出してくれます。</p>
        <div class="mono" id="promptText">${esc(CLAUDE_PROMPT)}</div>
        <div class="btnrow" style="margin-top:10px">
          <button class="btn ghost" id="copy-prompt">この覚書を写す</button>
        </div>
      </div>
      <div class="panel">
        <h3>保 管 の 具 合</h3>
        <p class="one-line">蔵書はこの端末の中に納められます。空きが尽きると新しい蔵書を保管できなくなります。</p>
        <p class="status" id="lib-usage">調べています…</p>
      </div>

      <div class="panel">
        <h3>始 末</h3>
        <p>この端末に保管された蔵書をすべて消します。書き出しを済ませてからどうぞ。</p>
        <div class="btnrow"><button class="btn danger" id="wipe">書架を空にする</button></div>
      </div>
    </div>`;
  bindCards();

  const usage = $('#lib-usage');
  if (usage) {
    const mb = b => b >= 1048576 ? (b / 1048576).toFixed(1) + 'MB' : Math.round(b / 1024) + 'KB';
    const own = new Blob([JSON.stringify(snapshot())]).size;
    const where = storeBroken ? '旧い保管所（五百万字ほどで頭打ちになります）' : '蔵（容量に余裕があります）';
    usage.textContent = `蔵書の大きさ ${mb(own)}　·　保管先 ${where}`;
    if (navigator.storage?.estimate) {
      navigator.storage.estimate().then(e => {
        if (e.quota) usage.textContent += `　·　まだ置ける目安 ${mb(Math.max(0, e.quota - (e.usage || 0)))}`;
      }).catch(() => {});
    }
  }

  $('#imp-paste').addEventListener('click', () => importDialog());
  $('#imp-file').addEventListener('click', importFile);
  $('#exp-json').addEventListener('click', exportJSON);
  $('#exp-url').addEventListener('click', () => shareDialog(state.works, '書架まるごと'));
  $('#copy-prompt').addEventListener('click', () => copy(CLAUDE_PROMPT, '覚書を写しました'));
  $('#wipe').addEventListener('click', () => {
    confirmDialog('書架を空にしますか', 'この端末の蔵書がすべて失われます。取り消せません。', () => {
      state.works = []; save(); toast('書架を空にしました'); go('/');
    });
  });
}

const CLAUDE_PROMPT = `これまで書いた小説を、次のJSON形式だけで出力してください（説明文なし・コードブロック内）。
{"works":[{"title":"題名","series":"連作名(なければ空文字)","order":1,"world":"叢書名(任意。後日談も同じ名にする)","kind":"本編/後日談/番外編(任意)","pos":1,"summary":"あらすじ","tags":["タグ"],"body":"本文。段落は空行、見出しは # 、ルビは 漢字《かんじ》"}]}`;

/* ---------- 取り込み ---------- */
function importDialog(prefill) {
  const el = dialog(`
    <h3>貼り付けて取り込む</h3>
    <p>小説の本文、書き出したJSON、共有URLのいずれでも構いません。</p>
    <div class="field">
      <textarea id="imp-text" rows="10" placeholder="ここに貼り付けます">${esc(prefill || '')}</textarea>
    </div>
    <div class="field">
      <label style="display:flex;gap:8px;align-items:center;font-family:var(--sans);cursor:pointer">
        <input type="checkbox" id="imp-split" style="width:auto"> 本文中の「##」見出しごとに、別の話として分ける
      </label>
    </div>
    <div class="form-actions">
      <button class="btn primary" id="imp-ok">取り込む</button>
      <button class="btn ghost" data-close>やめる</button>
    </div>`);
  $('#imp-ok', el).addEventListener('click', async () => {
    const text = $('#imp-text', el).value.trim();
    if (!text) return;
    const split = $('#imp-split', el).checked;
    try {
      const works = await parseImport(text, split);
      if (!works.length) return toast('取り込めるものが見つかりませんでした');
      mergeWorks(works);
      closeDialog();
      toast(works.length + ' 件を取り込みました');
      go('/');
      render();
    } catch (e) { console.error(e); toast('取り込みに失敗しました'); }
  });
}

async function parseImport(text, split) {
  // 1) 共有URL / 共有コード
  const m = text.match(/#import=([A-Za-z0-9_\-]+)/) || (/^[01][A-Za-z0-9_\-]{20,}$/.test(text.trim()) ? [null, text.trim()] : null);
  if (m) {
    const data = await decodePayload(m[1]);
    if (data?.works) return data.works.map(normalize);
  }
  // 2) JSON
  const jsonSrc = extractJSON(text);
  if (jsonSrc) {
    try {
      const data = JSON.parse(jsonSrc);
      const arr = Array.isArray(data) ? data : (data.works || (data.title ? [data] : null));
      if (arr) return arr.map(normalize);
    } catch (e) { /* 本文として扱う */ }
  }
  // 3) 素の本文
  return parseProse(text, split);
}

function extractJSON(text) {
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const src = (fence ? fence[1] : text).trim();
  if (src.startsWith('{') || src.startsWith('[')) return src;
  const i = src.search(/[{[]/);
  if (i >= 0 && /"(works|title|body)"/.test(src)) return src.slice(i);
  return null;
}

function parseProse(text, split) {
  const clean = text.replace(/\r\n?/g, '\n').replace(/```[a-z]*\n?/g, '').trim();
  const lines = clean.split('\n');
  let seriesTitle = '', start = 0;
  const h1 = lines.findIndex(l => /^#\s+\S/.test(l));
  if (h1 === 0) { seriesTitle = lines[0].replace(/^#\s+/, '').trim(); start = 1; }

  const rest = lines.slice(start).join('\n').trim();

  if (split) {
    const parts = rest.split(/\n(?=##\s+)/).map(s => s.trim()).filter(Boolean);
    if (parts.length > 1) {
      return parts.map((p, i) => {
        const t = p.match(/^##\s+(.*)$/m);
        return normalize({
          title: t ? t[1].trim() : `第${i + 1}話`,
          series: seriesTitle,
          order: i + 1,
          body: p.replace(/^##\s+.*$/m, '').trim(),
          createdAt: Date.now() + i
        });
      });
    }
  }
  const title = seriesTitle || (rest.match(/^##\s+(.*)$/m)?.[1] || rest.split('\n')[0] || '無題').slice(0, 60).trim();
  return [normalize({ title, body: seriesTitle ? rest : rest, createdAt: Date.now() })];
}

function mergeWorks(works) {
  for (const w of works) {
    if (!w.shelf || !state.shelves.some(s => s.id === w.shelf)) w.shelf = state.current;
    const i = state.works.findIndex(x => x.id === w.id);
    if (i >= 0) state.works[i] = w; else state.works.push(w);
  }
  save();
}

function importFile() {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.json,.txt,.md,application/json,text/plain';
  input.addEventListener('change', async () => {
    const f = input.files?.[0];
    if (!f) return;
    const text = await f.text();
    const works = await parseImport(text, false);
    if (!works.length) return toast('取り込めるものが見つかりませんでした');
    mergeWorks(works);
    toast(works.length + ' 件を取り込みました');
    render();
  });
  input.click();
}

/* ---------- 書き出し ---------- */
function exportJSON() {
  const blob = new Blob([JSON.stringify({ works: state.works, exportedAt: new Date().toISOString() }, null, 2)],
    { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `書架_${fmtDate(Date.now()).replace(/\./g, '')}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  toast('JSONを書き出しました');
}

/* ---------- 共有URL（gzip + base64url をハッシュに載せる） ---------- */
const b64u = {
  enc(bytes) {
    let s = '';
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  },
  dec(str) {
    const s = str.replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(s + '==='.slice((s.length + 3) % 4));
    return Uint8Array.from(bin, c => c.charCodeAt(0));
  }
};

async function encodePayload(obj) {
  const json = JSON.stringify(obj);
  const bytes = new TextEncoder().encode(json);
  if (typeof CompressionStream === 'function') {
    const cs = new CompressionStream('gzip');
    const buf = await new Response(new Blob([bytes]).stream().pipeThrough(cs)).arrayBuffer();
    return '1' + b64u.enc(new Uint8Array(buf));
  }
  return '0' + b64u.enc(bytes);
}

async function decodePayload(payload) {
  const flag = payload[0];
  const bytes = b64u.dec(payload.slice(1));
  if (flag === '1') {
    const ds = new DecompressionStream('gzip');
    const buf = await new Response(new Blob([bytes]).stream().pipeThrough(ds)).arrayBuffer();
    return JSON.parse(new TextDecoder().decode(buf));
  }
  return JSON.parse(new TextDecoder().decode(bytes));
}

async function shareDialog(works, label) {
  const payload = await encodePayload({ v: 1, works });
  const base = location.origin + location.pathname;
  const url = base + '#import=' + payload;
  const long = url.length > 12000;

  const el = dialog(`
    <h3>共有URL — ${esc(label)}</h3>
    <p>このURLの中に本文そのものが入っています。チャットや自分宛のメモに貼っておけば、開くだけで書架に戻せます。${long ? '<br><strong>※ 長すぎて一部の場所に貼れないことがあります。JSON書き出しの併用をおすすめします。</strong>' : ''}</p>
    <div class="mono" id="urlbox">${esc(url)}</div>
    <p style="margin-top:8px">${works.length} 件 &middot; ${url.length.toLocaleString()} 文字</p>
    <div class="form-actions">
      <button class="btn primary" id="cp">URLを写す</button>
      <button class="btn ghost" id="cp2">JSONを写す</button>
      <span class="spacer"></span>
      <button class="btn ghost" data-close>閉じる</button>
    </div>`);
  $('#cp', el).addEventListener('click', () => copy(url, 'URLを写しました'));
  $('#cp2', el).addEventListener('click', () => copy(JSON.stringify({ works }, null, 1), 'JSONを写しました'));
}

async function copy(text, msg) {
  try {
    await navigator.clipboard.writeText(text);
    toast(msg || '写しました');
  } catch (e) {
    const ta = document.createElement('textarea');
    ta.value = text; document.body.appendChild(ta); ta.select();
    document.execCommand('copy'); ta.remove();
    toast(msg || '写しました');
  }
}

/* =============================================================
   ダイアログ
   ============================================================= */
function dialog(html) {
  const layer = $('#dialog-layer');
  layer.innerHTML = `<div class="overlay"><div class="modal">${html}</div></div>`;
  const overlay = $('.overlay', layer);
  overlay.addEventListener('click', e => { if (e.target === overlay) closeDialog(); });
  $$('[data-close]', layer).forEach(b => b.addEventListener('click', closeDialog));
  document.addEventListener('keydown', escClose);
  return layer;
}
function closeDialog() {
  $('#dialog-layer').innerHTML = '';
  document.removeEventListener('keydown', escClose);
}
function escClose(e) { if (e.key === 'Escape') closeDialog(); }

// 一行だけ書いてもらう帳面
function promptDialog({ title, desc, label, value, options, hint, okText, onOk }) {
  const el = dialog(`
    <h3>${esc(title)}</h3>
    <p>${desc}</p>
    <div class="field">
      <label for="pd">${esc(label)}</label>
      <input id="pd" list="pd-list" value="${esc(value || '')}" autocomplete="off" spellcheck="false">
      <datalist id="pd-list">${(options || []).map(o => `<option value="${esc(o)}">`).join('')}</datalist>
      ${hint ? `<span class="hint">${hint}</span>` : ''}
    </div>
    <div class="form-actions">
      <button class="btn primary" id="pd-ok">${esc(okText || '改める')}</button>
      <button class="btn ghost" data-close>やめる</button>
    </div>`);
  const input = $('#pd', el);
  const fire = () => onOk(input.value.trim());
  $('#pd-ok', el).addEventListener('click', fire);
  input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); fire(); } });
  setTimeout(() => { input.focus(); input.select(); }, 40);
}

// 連作名・叢書名を、その名を持つ蔵書すべてでいちどに書き替える
function renameGroup(field, oldName) {
  const isSeries = field === 'series';
  const label = isSeries ? '連作名' : '叢書名';
  const members = lib().filter(w => w[field] === oldName);
  const others = Array.from(new Set(lib().map(w => w[field]).filter(v => v && v !== oldName)));

  promptDialog({
    title: label + 'を改める',
    desc: `「${esc(oldName)}」を名乗る <strong>${members.length} 編</strong>すべての${label}を、いちどに書き替えます。本文と題名はそのままです。`,
    label: '新しい' + label,
    value: oldName,
    options: others,
    hint: `すでにある名前を入れると、そちらと一つにまとまります。空欄にすると${isSeries ? 'すべて単巻に戻ります' : '叢書から外れます'}。`,
    onOk: next => {
      if (next === oldName) return closeDialog();
      for (const w of members) w[field] = next;
      save();
      closeDialog();
      toast(members.length + ' 編の' + label + 'を改めました');
      if (!next) go('/');
      else go((isSeries ? '/series/' : '/g/') + encodeURIComponent(next));
      render();
    }
  });
}

// 連作や叢書を、まとまりごと除籍する（直後なら元に戻せる）
function removeGroup(works, label, what) {
  const n = works.length;
  confirmDialog(
    what + 'をまとめて除籍しますか',
    `「${label}」の ${n} 編を、まとめて書架から取り除きます。` +
    (what === '叢書' ? '中の連作も単巻も、すべて取り除きます。' : '') +
    '　直後であれば「元に戻す」で戻せます。',
    () => {
      const ids = new Set(works.map(w => w.id));
      const removed = state.works.filter(w => ids.has(w.id));
      state.works = state.works.filter(w => !ids.has(w.id));
      save();
      go('/');
      render();
      toast(n + ' 編を除籍しました', () => {
        state.works.push(...removed);
        save();
        toast('書架に戻しました');
        render();
      });
    }
  );
}

// 連作まるごとを、ひとつの叢書に入れる
function assignWorld(seriesName) {
  const members = lib().filter(w => w.series === seriesName);
  const now = members.find(w => w.world)?.world || '';
  const options = Array.from(new Set(lib().flatMap(w => [w.world, w.series]).filter(Boolean)));

  promptDialog({
    title: 'この連作を叢書に入れる',
    desc: `「${esc(seriesName)}」の <strong>${members.length} 話</strong>すべてを、ひとつの叢書に入れます。後日談や番外編に同じ名前を付ければ、同じ棚に並びます。`,
    label: '叢書（まとまり）の名',
    value: now || seriesName,
    options,
    hint: '空欄にすると、叢書から外れます。',
    okText: '入れる',
    onOk: next => {
      for (const w of members) w.world = next;
      save();
      closeDialog();
      toast(next ? members.length + ' 話を「' + next + '」に入れました' : '叢書から外しました');
      if (next) go('/g/' + encodeURIComponent(next));
      render();
    }
  });
}

function confirmDialog(title, msg, onOk) {
  const el = dialog(`
    <h3>${esc(title)}</h3>
    <p>${esc(msg)}</p>
    <div class="form-actions">
      <button class="btn danger" id="ok">はい</button>
      <button class="btn ghost" data-close>いいえ</button>
    </div>`);
  $('#ok', el).addEventListener('click', () => { closeDialog(); onOk(); });
}

/* =============================================================
   起動
   ============================================================= */
function updateStat() {
  const n = lib().length;
  const c = lib().reduce((s, w) => s + countChars(w.body), 0);
  $('#stat').textContent = n ? `蔵書 ${n} 冊 ・ ${fmtCount(c)}` : '蔵書 0 冊';
}

function render() {
  applyTheme();
  cameFrom = lastHash;              // どの画面から来たか（栞を辿るため）
  lastHash = location.hash;
  route();
  updateStat();
  const h = location.hash.replace(/^#/, '');
  $('#btn-home').hidden = (h === '' || h === '/');
  document.body.dataset.view = h.startsWith('/w/') ? 'reader' : 'shelf';
  if (!h.startsWith('/w/')) $('#btn-back').hidden = true;
}

async function handleImportHash() {
  const m = location.hash.match(/^#import=([A-Za-z0-9_\-]+)$/);
  if (!m) return false;
  history.replaceState(null, '', location.pathname + location.search + '#/');
  try {
    const data = await decodePayload(m[1]);
    const works = (data.works || []).map(normalize);
    if (!works.length) return false;
    const known = works.filter(w => state.works.some(x => x.id === w.id)).length;
    confirmDialog(
      'このURLに蔵書が入っています',
      `${works.length} 件（${works.map(w => w.title).slice(0, 3).join('、')}${works.length > 3 ? ' ほか' : ''}）を書架に納めますか。${known ? `うち ${known} 件は同じ蔵書として上書きされます。` : ''}`,
      () => { mergeWorks(works); toast(works.length + ' 件を納めました'); render(); }
    );
    return true;
  } catch (e) {
    console.error(e);
    toast('URLの中身を読み取れませんでした');
    return false;
  }
}

async function init() {
  await load();
  $('#btn-new').addEventListener('click', () => go('/new'));
  $('#btn-archive').addEventListener('click', () => go('/archive'));
  $('#btn-sound').addEventListener('click', () => go('/sound'));
  $('#btn-back').addEventListener('click', e => go(e.currentTarget.dataset.to));
  $('#btn-home').addEventListener('click', () => {
    $('#search').value = '';
    query = '';
    go('/');
    render();
  });
  $('#search').addEventListener('input', e => {
    query = e.target.value.trim();
    if (location.hash && location.hash !== '#/' && location.hash !== '') { location.hash = '/'; }
    else renderShelf();
  });
  window.addEventListener('hashchange', () => {
    if (location.hash.startsWith('#import=')) { handleImportHash(); return; }
    render();
  });

  // 二本指・ダブルタップでの拡大は切る（文字の大小は閲覧画面の「小／大」で変える）
  ['gesturestart', 'gesturechange', 'gestureend'].forEach(t =>
    document.addEventListener(t, e => e.preventDefault(), { passive: false }));
  document.addEventListener('touchmove', e => {
    if (e.touches.length > 1) e.preventDefault();
  }, { passive: false });

  window.addEventListener('beforeinstallprompt', e => {
    e.preventDefault(); deferredInstall = e; $('#btn-install').hidden = false;
  });
  $('#btn-install').addEventListener('click', async () => {
    if (!deferredInstall) return;
    deferredInstall.prompt();
    await deferredInstall.userChoice;
    deferredInstall = null; $('#btn-install').hidden = true;
  });

  applyTheme();
  // 画面を閉じる間際にも、書き残しがあれば流し込む
  const lastChance = () => { if (dirty || saveTimer) { clearTimeout(saveTimer); saveTimer = null; flush(); } };
  window.addEventListener('pagehide', lastChance);
  document.addEventListener('visibilitychange', () => { if (document.hidden) lastChance(); });

  Sound.init();
  handleImportHash().then(handled => { if (!handled) render(); else updateStat(); });

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(e => console.warn('SW登録に失敗', e));
    });
  }
}

document.addEventListener('DOMContentLoaded', init);
