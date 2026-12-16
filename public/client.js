'use strict';
const app = document.getElementById('app');
const toastEl = document.getElementById('toast');

let S = null; // laatste state van de server
let selected = null;
let lastSeq = 0;
let session = null;
try { session = JSON.parse(localStorage.getItem('take5') || 'null'); } catch {}
let pendingName = localStorage.getItem('take5name') || '';
let pendingAv = 0; // gekozen avatar (1-6), 0 = letter
try { pendingAv = +localStorage.getItem('take5avatar') || 0; } catch {}
const AVATARS = 6;
let pendingCode = '';
let pendingOwn = ''; // zelfgekozen code bij 'kamer maken'
let inviteCode = ''; // code uit een uitnodigingslink
let oldSession = null; // bewaarde kamer, niet hervat omdat je via een uitnodiging voor een andere kamer kwam

// Voorkeuren (blijven bewaard op dit apparaat)
const prefs = (() => {
  const KEY = 'take5prefs';
  const p = { xmas: true, sound: true, shouts: true, fx: true, vibrate: true, wake: true };
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) || 'null');
    if (saved) Object.assign(p, saved);
    else if (localStorage.getItem('take5mute') === '1') p.sound = false; // oude mute-instelling meenemen
  } catch {}
  return new Proxy(p, { set(t, k, v) { t[k] = v; try { localStorage.setItem(KEY, JSON.stringify(t)); } catch {} return true; } });
})();

const points = (n) => (n === 55 ? 7 : n % 11 === 0 ? 5 : n % 10 === 0 ? 3 : n % 5 === 0 ? 2 : 1);
const sum = (a) => a.reduce((s, c) => s + points(c), 0);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function toast(m) {
  toastEl.textContent = m;
  toastEl.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => (toastEl.hidden = true), 3000);
}

const API = '/api/game';
let busy = false;
let lastCmp = '';

async function post(m) {
  const r = await fetch(API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...m, ...(session ? { code: session.code, token: session.token, pid: session.id } : {}) }),
  });
  let j;
  try { j = await r.json(); } catch { throw new TypeError('Server niet bereikbaar'); } // bijv. een 502-pagina
  if (!r.ok) throw new Error(j.error || 'Fout');
  return j;
}

function onResponse(j) {
  if (j.token) {
    session = { code: j.code, token: j.token, id: j.id };
    localStorage.setItem('take5', JSON.stringify(session));
    oldSession = null; inviteCode = '';
    if (location.search) history.replaceState(null, '', location.pathname); // ?code=… is gebruikt
  }
  netOk();
  if (j.left) return clearSession();
  if (S && S.code === j.state.code && j.state.v < S.v) return; // oud antwoord
  const cmp = JSON.stringify({ ...j.state, now: 0, chat: 0 });
  const changed = !S || cmp !== lastCmp;
  lastCmp = cmp;
  S = j.state;
  if (location.search && S.code) history.replaceState(null, '', location.pathname); // ?code=… is gebruikt
  if (S.now) skew = S.now - Date.now();
  if (changed) render();
  chatUpdate(S.chat || []);
  wakeSync();
  titleSync();
  if (!busy) schedulePoll();
}

function fail(e) {
  if (e instanceof TypeError) { netFail(); return; } // netwerk even weg: volgende poll probeert opnieuw
  toast(e.message);
  if (e.message === 'Sessie verlopen' || (session && e.message === 'Kamer niet gevonden')) clearSession();
}

function clearSession() {
  session = null;
  S = null;
  chatReset();
  lastCmp = '';
  localStorage.removeItem('take5');
  render();
}

function send(m) {
  return post(m).then(onResponse).catch(fail);
}

// Stand ophalen (Vercel kent geen WebSockets). Tempo past zich aan, en bij een lopende
// animatie vragen we precies op het moment dat de volgende stap klaar is.
let skew = 0; // verschil tussen server- en clientklok
let pollTimer = null;
const serverNow = () => Date.now() + skew;
function nextDelay() {
  if (document.hidden) return 4000; // tabblad op de achtergrond: rustiger
  if (netFails) return Math.min(5000, 1000 + netFails * 700); // geen verbinding: niet bestoken
  if (!S) return 1000;
  const g = S.gamePhase;
  let d = S.phase !== 'game' ? 1000 : g === 'resolving' || g === 'chooseRow' || g === 'roundEnd' ? 450 : 700;
  if (S.phase === 'game' && g === 'resolving' && S.deadline) d = Math.min(d, Math.max(60, S.deadline - serverNow() + 50));
  return d;
}
function schedulePoll(ms = nextDelay()) {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(pollNow, ms);
}
async function pollNow() {
  if (!session) return schedulePoll(1000);
  if (busy) return schedulePoll(150);
  busy = true;
  try { onResponse(await post({ t: 'poll' })); } catch (e) { fail(e); } finally { busy = false; schedulePoll(); }
}
schedulePoll(800);

// ---------- geluid, trillen, effecten ----------
const sfx = (() => {
  let ctx = null;
  const ac = () => {
    if (!ctx) { try { ctx = new (window.AudioContext || window.webkitAudioContext)(); } catch {} }
    if (ctx && ctx.state === 'suspended') ctx.resume();
    return ctx;
  };
  const tone = (type, f0, f1, dur, vol = 0.12, delay = 0, vib = 0) => {
    const a = !prefs.sound ? null : ac();
    if (!a) return;
    const t = a.currentTime + delay;
    const o = a.createOscillator();
    const g = a.createGain();
    o.type = type;
    o.frequency.setValueAtTime(f0, t);
    o.frequency.exponentialRampToValueAtTime(Math.max(1, f1), t + dur);
    if (vib) {
      const l = a.createOscillator(); const lg = a.createGain();
      l.frequency.value = 6; lg.gain.value = vib; l.connect(lg); lg.connect(o.frequency); l.start(t); l.stop(t + dur);
    }
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(vol, t + 0.015);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g); g.connect(a.destination);
    o.start(t); o.stop(t + dur + 0.02);
  };
  const noise = (dur, vol, f0, f1, delay = 0) => {
    const a = !prefs.sound ? null : ac();
    if (!a) return;
    const t = a.currentTime + delay;
    const buf = a.createBuffer(1, Math.max(1, Math.floor(a.sampleRate * dur)), a.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    const s = a.createBufferSource(); s.buffer = buf;
    const f = a.createBiquadFilter(); f.type = 'bandpass'; f.Q.value = 1.2;
    f.frequency.setValueAtTime(f0, t); f.frequency.exponentialRampToValueAtTime(f1, t + dur);
    const g = a.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(vol, t + dur * 0.3);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    s.connect(f); f.connect(g); g.connect(a.destination); s.start(t);
  };
  return {
    get muted() { return !prefs.sound; },
    unlock: ac,
    tick() { tone('triangle', 900, 700, 0.06, 0.06); },
    flip(delay = 0) { noise(0.07, 0.25, 3500, 1800, delay); tone('triangle', 520, 380, 0.05, 0.05, delay); },
    whoosh(delay = 0) { noise(0.32, 0.3, 500, 3200, delay); },
    land(delay = 0) { tone('sine', 150, 55, 0.16, 0.28, delay); noise(0.05, 0.22, 2500, 900, delay); },
    moo(l = 2) { const d = 0.5 + l * 0.14; tone('sawtooth', 230 - l * 14, 120 - l * 8, d, 0.05 + l * 0.012, 0, 8 + l * 2); tone('sine', 110 - l * 6, 60, d, 0.1 + l * 0.015); },
    // zware klap: hoe hoger het niveau, hoe dieper, langer en vuiler
    slam(l = 2) {
      tone('sine', 140 - l * 8, 28, 0.22 + l * 0.1, Math.min(0.55, 0.26 + l * 0.07));
      noise(0.1 + l * 0.05, Math.min(0.6, 0.25 + l * 0.08), 4000, 300);
      if (l >= 3) { tone('sawtooth', 90, 30, 0.35 + l * 0.05, 0.1 + l * 0.02, 0.02); noise(0.4, 0.22, 1200, 120, 0.05); }
      if (l >= 5) { tone('square', 60, 25, 0.6, 0.12, 0.08); noise(0.7, 0.25, 800, 80, 0.1); }
    },
    score(i = 0) { tone('triangle', 520 + i * 90, 520 + i * 90, 0.14, 0.07, i * 0.09); },
    ding() { tone('sine', 880, 880, 0.18, 0.1); tone('sine', 1320, 1320, 0.3, 0.07, 0.09); },
    alert() { tone('square', 440, 440, 0.1, 0.06); tone('square', 440, 440, 0.1, 0.06, 0.16); },
    win() { [523, 659, 784, 1047, 1319].forEach((f, i) => tone('triangle', f, f, 0.35, 0.1, i * 0.11)); },
  };
})();
const buzz = (p) => { if (prefs.vibrate && navigator.vibrate) { try { navigator.vibrate(p); } catch {} } };
document.addEventListener('pointerdown', () => sfx.unlock(), { once: true });

const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const flights = new Map(); // id -> selector van een doelkaart die verborgen blijft tot de vlucht klaar is
let flightId = 0;
let prev = { code: null, round: 0, chosen: {}, revealKey: '', phase: '', scores: {}, over: false, myRow: false };
let playRect = null;

function rehide() {
  for (const sel of flights.values()) {
    const e = app.querySelector(sel);
    if (e) e.style.visibility = 'hidden';
  }
}

/** Vlieg `ghost` (een kloon boven de pagina) van rechthoek `from` naar element `toEl`. */
function fly(ghost, from, toEl, o = {}) {
  const { dur = 800, delay = 0, sel, lift = -18, rot = -8, onland, slam = 0, z = 30 } = o;
  const tr = toEl.getBoundingClientRect();
  const dx = from.left - tr.left;
  const dy = from.top - tr.top;
  const s0 = from.width / tr.width;
  Object.assign(ghost.style, {
    position: 'fixed', left: tr.left + 'px', top: tr.top + 'px', width: tr.width + 'px', height: tr.height + 'px',
    margin: 0, zIndex: z, pointerEvents: 'none', willChange: 'transform',
  });
  ghost.style.setProperty('--w', tr.width + 'px');
  document.body.appendChild(ghost);
  const id = ++flightId;
  if (sel) { flights.set(id, sel); toEl.style.visibility = 'hidden'; }
  const end = () => {
    ghost.remove();
    flights.delete(id);
    const el = sel ? app.querySelector(sel) : toEl;
    if (el) {
      el.style.visibility = '';
      el.classList.remove('land', 'slam'); void el.offsetWidth;
      if (slam) { el.style.setProperty('--lv', slam); el.classList.add('slam'); } else el.classList.add('land');
    }
    if (onland) onland(el);
  };
  const frames = slam
    ? [ // omhoog en dan met volle snelheid naar beneden
      { transform: `translate(${dx}px, ${dy}px) scale(${s0}) rotate(${rot}deg)`, boxShadow: '0 4px 10px rgba(0,0,0,.4)', easing: 'cubic-bezier(.2,.7,.3,1)' },
      { transform: `translate(${dx * 0.2}px, ${dy * 0.2 + lift}px) scale(${1.25 + slam * 0.1}) rotate(${2 + slam}deg)`, boxShadow: '0 40px 50px -8px rgba(0,0,0,.75)', offset: 0.55, easing: 'cubic-bezier(.7,0,1,.6)' },
      { transform: 'none', boxShadow: '0 6px 16px -6px rgba(0,0,0,.55)' },
    ]
    : [
      { transform: `translate(${dx}px, ${dy}px) scale(${s0}) rotate(${rot}deg)`, boxShadow: '0 4px 10px rgba(0,0,0,.4)' },
      { transform: `translate(${dx * 0.22}px, ${dy * 0.22 + lift}px) scale(1.2) rotate(3deg)`, boxShadow: '0 30px 40px -8px rgba(0,0,0,.7)', offset: 0.72 },
      { transform: 'none', boxShadow: '0 6px 16px -6px rgba(0,0,0,.55)' },
    ];
  ghost.animate(frames, { duration: dur, delay, easing: slam ? 'linear' : 'cubic-bezier(.22,.9,.3,1)', fill: 'both' }).finished.then(end, end);
}

const elFrom = (html) => { const t = document.createElement('div'); t.innerHTML = html.trim(); return t.firstElementChild; };

// Niveaus volgen de punten: 5, 6, 7, 8, 9, 10+ (niveau 1..6). Onder de 5 punten: alleen een lichte landing.
const lvlOf = (pts) => (pts < 5 ? 0 : Math.min(pts, 10) - 4);
const strength = (L) => (L ? 1.6 + L * 0.7 : 1); // vloeiende sterkte voor alle effecten
// Korte, brutale kreten; {n} = naam van de speler die de rij pakt. Van vriendelijk (5 punten) naar hard (10+).
const SHOUTS = [
  [],
  ['Boem!', 'Ouch!', 'Jammer man!', 'Lekker voor je!', 'Bro... gaat het?', 'Ik ga stuk!', 'Ik kom niet meer bij!'],
  ['Boem!', 'Lekker voor je, {n}!', 'Jammer man!', 'Sukkeltje!', 'Ouch!', 'Bro... gaat het?', 'Ik ga stuk!', 'Ik kom niet meer bij!'],
  ['Hoe dom ben je!', 'Lekker voor je, {n}!', 'Sukkeltje!', 'Tantoe Sulletje!', 'Jammer man, dombo!', 'Loser!', 'Ben je helemaal 100?', 'Vraag Claude even om te helpen!', 'Even allemaal {n} uitlachen!'],
  ['Wat kan je wel?!', 'Hoe dom ben je, sukkel!', 'Tantoe Sulletje!', 'Boem, dombo!', 'Ouch, kneus!', 'Loser!', 'Ben je helemaal 100?', 'Vraag Claude even om te helpen!'],
  ['Hoe dom ben je, dombo?!', 'Wat kan je wel, kneus?!', 'Lekker voor je, bitch!', 'Tantoe Sulletje!', 'Boem, bitch!', 'Fucking loser!', 'Loser, bitch!', 'Ben je helemaal 100?!', 'Vraag Claude even om te helpen!', 'Even allemaal {n} uitlachen!'],
  ['Boem, bitch!', 'Hoe dom ben je, dombo?!', 'Wat kan je wel, kneus?!', 'Lekker voor je, bitch!', 'Tantoe Sulletje!', 'Hoppa bitch!', 'Fucking loser!', 'Fucking loser, {n}!', 'Ongekende {titel}!', 'Ben je helemaal 100?!', 'Ik ga stuk!', 'Ik kom niet meer bij!', 'Bro... gaat het?', 'Even allemaal {n} uitlachen!'],
];
// Kerstkreten: in de kerstperiode (1 december t/m 6 januari) komen ze bovenop de gewone kreten.
// Hangt aan de datum, niet aan de schakelaar, zodat alle spelers bij dezelfde klap dezelfde tekst zien.
const XMAS_SHOUTS = [
  [],
  ['Ho ho ho... pech!', 'Foutje onder de kerstboom!', 'Stille nacht... niet voor jou'],
  ['Ho ho ho, {n}!', 'Rudolf lacht je uit', 'Jingle bells, jingle pech!', 'Kerstcadeautje voor {n}!'],
  ['Stoute-lijstje, {n}!', 'Jingle bells, {n} pakt de rij!', 'Dit komt in de kerstkaart, {n}!', 'Pakje voor {n}: koeienkoppen!'],
  ['Rood als Rudolfs neus, {n}!', 'Zelfs Rudolf kan beter', 'Kerstman: stoute lijst, {n}!', 'Gevallen als een kerstbal, {n}!'],
  ['Ho ho hoe dom ben je?!', 'De kerstman schaamt zich voor jou', 'Rudolf speelt beter, loser!', 'Kerstbal kapot, {n}!'],
  ['Kerstman: GEEN cadeau voor {n}!', 'Zelfs de kerstboom lacht om {n}', 'Kerst is verpest door {n}!', 'Rudolf pakt jouw cadeaus, bitch!', 'Jingle bells, jij bent de pineut!'],
];
let inKerst = () => { const d = new Date(); return d.getMonth() === 11 || (d.getMonth() === 0 && d.getDate() <= 6); };

// Titels voor {titel} (voor iedereen dezelfde, via de gedeelde seed)
const TITELS = ['sukkel', 'dombo', 'kneus', 'loser', 'bitch'];
// Voorspelbaar 'toeval': dezelfde seed geeft bij elke speler dezelfde tekst, kanteling, vonken en schudbeweging.
const seeded = (a) => () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const COLORS = ['#ef4444', '#f97316', '#fbbf24', '#ffffff', '#a855f7'];

/** De klap. L = niveau (0 = licht). Hoe hoger, hoe heftiger: schudden, flits, schokgolven, scherven, bas, trillen. */
function impact(L, rect, who = '', seed = 0, kind = '') {
  const k = strength(L);
  const rnd = seeded(seed * 2654435761 + 12345);
  sfx.slam(k);
  buzz(L === 0 ? [20] : k < 2.8 ? [40, 30, 50] : k < 3.6 ? [60, 40, 90] : k < 4.6 ? [80, 40, 110, 40, 140] : [120, 50, 160, 50, 220]);
  if (L === 0 || reduced()) return;
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  if (prefs.fx) {
  // schermschudden (alles behalve de vaste kaartenbalk: een transform op #app zou die laten verspringen)
  const amp = 2 + k * 3.2;
  const steps = Math.round(8 + k * 3);
  const kf = Array.from({ length: steps }, (_, i) => {
    const f = 1 - i / steps;
    return { transform: `translate(${(rnd() - 0.5) * 2 * amp * f}px, ${(rnd() - 0.5) * 2 * amp * f}px) rotate(${(rnd() - 0.5) * k * 0.3 * f}deg)` };
  }).concat({ transform: 'none' });
  [...app.children].filter((e) => !e.classList.contains('dock') && !e.classList.contains('rscore'))
    .forEach((e) => e.animate(kf, { duration: 280 + k * 130, easing: 'linear' }));
  // rode flits
  const fl = document.createElement('div');
  fl.className = 'flash';
  fl.style.setProperty('--o', Math.min(0.55, 0.08 + k * 0.09));
  fl.style.setProperty('--x', cx + 'px'); fl.style.setProperty('--y', cy + 'px');
  fl.style.animationDuration = 500 + k * 140 + 'ms';
  document.body.appendChild(fl);
  fl.addEventListener('animationend', () => fl.remove());
  // schokgolven
  for (let i = 0; i < Math.min(3, 1 + Math.floor(k / 2)); i++) {
    const r = document.createElement('div');
    r.className = 'shock';
    Object.assign(r.style, { left: cx + 'px', top: cy + 'px', animationDelay: i * 110 + 'ms', animationDuration: 650 + k * 90 + 'ms' });
    r.style.setProperty('--s', 5 + k * 2.2);
    document.body.appendChild(r);
    r.addEventListener('animationend', () => r.remove());
  }
  // scherven / vonken
  const n = Math.round(k * 9 + 4);
  for (let i = 0; i < n; i++) {
    const p = document.createElement('div');
    p.className = 'spark';
    const ang = rnd() * Math.PI * 2;
    const dist = 50 + rnd() * (60 + k * 55);
    const sz = 4 + rnd() * (3 + k * 1.5);
    Object.assign(p.style, { left: cx + 'px', top: cy + 'px', width: sz + 'px', height: sz * (rnd() > 0.5 ? 1 : 2.2) + 'px', background: COLORS[(rnd() * COLORS.length) | 0] });
    document.body.appendChild(p);
    const dx = Math.cos(ang) * dist;
    const dy = Math.sin(ang) * dist;
    p.animate([
      { transform: 'translate(-50%,-50%) rotate(0)', opacity: 1 },
      { transform: `translate(calc(-50% + ${dx}px), calc(-50% + ${dy - 20}px)) rotate(${rnd() * 540}deg)`, opacity: 1, offset: 0.55 },
      { transform: `translate(calc(-50% + ${dx * 1.1}px), calc(-50% + ${dy + 70 + k * 15}px)) rotate(${rnd() * 900}deg)`, opacity: 0 },
    ], { duration: 600 + rnd() * (400 + k * 120), easing: 'cubic-bezier(.2,.7,.4,1)', fill: 'forwards' }).finished.then(() => p.remove(), () => p.remove());
  }
  }
  if (!prefs.shouts) return;
  // schreeuw (altijd maar één tegelijk). Eigen toeval, zodat iedereen dezelfde tekst ziet ook als effecten uit staan.
  const rs = seeded(seed * 40503 + 99);
  document.querySelectorAll('.shout').forEach((e) => e.remove());
  const pool = inKerst() ? SHOUTS[L].concat(XMAS_SHOUTS[L]) : SHOUTS[L];
  let txt = pool[(rs() * pool.length) | 0].replace('{n}', who || 'jij').replace('{naam}', who || 'jij');
  txt = txt.replace('{titel}', TITELS[(rs() * TITELS.length) | 0]);
  if (L >= 4) txt = txt.toUpperCase();
  const t = document.createElement('div');
  t.className = 'shout' + (txt.length > 22 ? ' wrap' : '');
  t.textContent = txt;
  t.style.setProperty('--fs', (1.6 + k * 0.9) * (txt.length > 22 ? 0.62 : 1) + 'rem');
  t.style.setProperty('--dur', 2.3 + L * 0.15 + 's');
  t.style.setProperty('--tilt', (rs() > 0.5 ? 1 : -1) * (2 + k) + 'deg');
  document.body.appendChild(t);
  // echt meten: de tekst (incl. de 1,25x piek van de animatie) moet binnen het scherm blijven
  const maxW = innerWidth * 0.64;
  const w = Math.max(t.offsetWidth, t.scrollWidth); // layoutbreedte (incl. het langste woord), zonder de schaal van de animatie
  if (w > maxW) t.style.setProperty('--fs', parseFloat(t.style.getPropertyValue('--fs')) * (maxW / w) + 'rem');
  t.addEventListener('animationend', () => t.remove());
}

/** Na de klap: de gepakte rij vliegt naar de speler; +punten zweeft omhoog. `delay`: wacht op de klap. */
function takeRow(ev, rects, delay = 0, L = lvlOf(ev.points)) {
  const k = strength(L);
  const rnd = seeded(ev.seq * 977 + ev.card);
  const chip = app.querySelector(`.pl[data-pid="${ev.playerId}"] .avatar`);
  if (!chip) return;
  const cr = chip.getBoundingClientRect();
  const cx = cr.left + cr.width / 2;
  const cy = cr.top + cr.height / 2;
  const dur = 540 + 45 * k;
  const gap = 50 + 5 * k;
  (rects || []).forEach((r, i) => {
    const g = elFrom(cardHtml(ev.taken[i] ?? ev.taken[0]));
    g.style.setProperty('--w', r.width + 'px');
    Object.assign(g.style, { position: 'fixed', left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px', margin: 0, zIndex: 31, pointerEvents: 'none' });
    document.body.appendChild(g);
    const rotz = (rnd() - 0.5) * (40 + k * 30);
    g.animate([
      { transform: 'none', opacity: 1 },
      { transform: `translate(${(rnd() - 0.5) * k * 12}px, ${-10 - k * 5}px) scale(${1.05 + k * 0.03}) rotate(${rotz / 3}deg)`, opacity: 1, offset: 0.22 },
      { transform: `translate(${cx - r.left - r.width / 2}px, ${cy - r.top - r.height / 2}px) scale(.18) rotate(${rotz}deg)`, opacity: 0.1 },
    ], { duration: dur, delay: delay + i * gap, easing: 'cubic-bezier(.5,0,.8,.4)', fill: 'both' }).finished.then(() => g.remove(), () => g.remove());
  });
  const total = delay + dur + (rects ? rects.length * gap : 0) - 100;
  setTimeout(() => {
    chip.parentElement.classList.remove('hit'); void chip.offsetWidth;
    chip.parentElement.style.setProperty('--amp', 5 + k * 3 + 'px');
    chip.parentElement.classList.add('hit');
    const f = document.createElement('div');
    f.className = 'floatpts';
    f.style.fontSize = 1.9 + k * 0.5 + 'rem';
    f.innerHTML = `+${ev.points} ${cowSvg()}`;
    f.style.left = cx + 'px'; f.style.top = cy + 'px';
    document.body.appendChild(f);
    f.addEventListener('animationend', () => f.remove());
    sfx.moo(k);
    buzz([40, 50, 90]);
  }, Math.max(0, total * 0.75));
}

function tweenScores() {
  app.querySelectorAll('b[data-score]').forEach((b) => {
    const pid = b.dataset.pid;
    const to = +b.dataset.score;
    const from = prev.scores[pid];
    prev.scores[pid] = to;
    if (from === undefined || from === to || reduced()) return;
    const t0 = performance.now();
    const step = (t) => {
      const k = Math.min(1, (t - t0) / 900);
      b.textContent = Math.round(from + (to - from) * (1 - Math.pow(1 - k, 3)));
      if (k < 1 && b.isConnected) requestAnimationFrame(step);
    };
    b.textContent = from;
    requestAnimationFrame(step);
  });
}

function confetti(seed = 1) {
  if (reduced()) return;
  const rnd = seeded(seed * 4099 + 7);
  const cv = document.createElement('canvas');
  Object.assign(cv.style, { position: 'fixed', inset: 0, width: '100%', height: '100%', zIndex: 40, pointerEvents: 'none' });
  const dpr = Math.min(3, window.devicePixelRatio || 1);
  cv.width = innerWidth * dpr; cv.height = innerHeight * dpr;
  document.body.appendChild(cv);
  const x = cv.getContext('2d');
  x.scale(dpr, dpr);
  const cols = prefs.xmas ? ['#ef4444', '#22c55e', '#ffffff', '#fbbf24', '#dc2626'] : ['#34d399', '#22d3ee', '#fbbf24', '#ef4444', '#a855f7', '#ffffff'];
  const ps = Array.from({ length: 160 }, () => ({
    x: innerWidth / 2 + (rnd() - 0.5) * 200, y: innerHeight * 0.55, vx: (rnd() - 0.5) * 16,
    vy: -rnd() * 18 - 6, w: 6 + rnd() * 6, h: 4 + rnd() * 5, r: rnd() * 6, vr: (rnd() - 0.5) * 0.4,
    c: cols[(rnd() * cols.length) | 0],
  }));
  const t0 = performance.now();
  const loop = (t) => {
    x.clearRect(0, 0, innerWidth, innerHeight);
    for (const p of ps) {
      p.vy += 0.45; p.vx *= 0.99; p.x += p.vx; p.y += p.vy; p.r += p.vr;
      x.save(); x.translate(p.x, p.y); x.rotate(p.r); x.fillStyle = p.c; x.fillRect(-p.w / 2, -p.h / 2, p.w, p.h); x.restore();
    }
    if (t - t0 < 3500) requestAnimationFrame(loop); else cv.remove();
  };
  requestAnimationFrame(loop);
}

const canHover = matchMedia('(hover: hover)').matches;

// ---------- rendering ----------
const cowSvg = (n = 1) => '<svg class="cow"><use href="#cow"/></svg>'.repeat(n);
const hue = (s) => [...String(s)].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) % 360, 7);
const avatar = (name, img = 0, extra = '') => img
  ? `<span class="avatar img" style="background-image:url(/avatars/${img}.webp)" role="img" aria-label="${esc(name)}">${extra}</span>`
  : `<span class="avatar" style="--h:${hue(name)}">${esc([...name][0] || '?').toUpperCase()}${extra}</span>`;
/** Keuzerij: letter (0) of een van de plaatjes. */
const avPicker = (cur, name) => `<div class="avpick" role="radiogroup" aria-label="Kies je avatar">${[0, ...Array.from({ length: AVATARS }, (_, i) => i + 1)].map((n) =>
  `<button type="button" class="avopt ${n === cur ? 'on' : ''}" data-av="${n}" role="radio" aria-checked="${n === cur}" aria-label="${n ? 'Avatar ' + n : 'Alleen je letter'}">${avatar(name || 'Speler', n)}</button>`).join('')}</div>`;
function saveAv(n) { pendingAv = n; try { localStorage.setItem('take5avatar', n); } catch {} }

function cardHtml(n, cls = '') {
  const p = points(n);
  return `<div class="card p${p} ${cls}" data-card="${n}"><span class="num">${n}</span><span class="cows ${p > 2 ? 'cnt' : ''}">${p > 2 ? `${cowSvg()}<b>${p}</b>` : cowSvg(p)}</span></div>`;
}

function cardBack(pid, extra = '') {
  return `<div class="card sm back ${extra}" data-pid="${pid}">${cowSvg()}</div>`;
}

function setMain(cls) {
  if (app.className !== cls && app.animate && !reduced()) {
    app.animate([{ opacity: 0, transform: 'translateY(10px)' }, { opacity: 1, transform: 'none' }], { duration: 280, easing: 'cubic-bezier(.2,.8,.2,1)' });
  }
  app.className = cls;
}

function render() {
  if (!S) return renderHome();
  if (S.phase === 'lobby') return renderLobby();
  renderGame();
}

function renderHome() {
  setMain('home');
  document.documentElement.classList.remove('noscroll');
  const fan = [[8, -16], [15, -8], [55, 0], [40, 8], [77, 16]]
    .map(([n, rot], i) => `<div class="fan-card" style="--r:${rot}deg;--i:${i}">${cardHtml(n)}</div>`).join('');
  const invited = !!inviteCode;
  app.innerHTML = `
    <section class="hero2">
      <div class="fan" aria-hidden="true">${fan}</div>
      <h1><span class="cow-wrap"><svg class="cow hero-cow"><use href="#cow"/></svg></span><span class="grad-text">Take 5!</span></h1>
      <p>Niet de 6e kaart leggen! Speel online met 2 tot 10 vrienden, ieder op het eigen scherm.</p>
    </section>
    <div class="panel home-card">
      ${invited ? `<div class="invited">🎉 Je bent uitgenodigd voor kamer <b>${esc(inviteCode)}</b></div>` : ''}
      ${oldSession ? `<div class="oldroom">Je zit nog in kamer <b>${esc(oldSession.code)}</b> <button class="link" id="back-old">Terug naar die kamer</button></div>` : ''}
      <label class="lbl" for="name">Jouw naam</label>
      <div class="name-row"><span id="homeav">${avatar(pendingName || 'Speler', pendingAv)}</span>
        <input id="name" placeholder="Hoe heet je?" maxlength="20" value="${esc(pendingName)}" autocomplete="nickname"></div>
      <div id="homepick">${avPicker(pendingAv, pendingName)}</div>
      <button id="create" class="lg block ${invited ? 'sec' : ''}">${cowSvg()} Kamer maken</button>
      <button class="link" id="own-toggle" aria-expanded="${!!pendingOwn}">✏️ Eigen kamercode kiezen</button>
      <div id="own-wrap" ${pendingOwn ? '' : 'hidden'}><input id="owncode" placeholder="Bijv. FAMILIE of KERST2026" maxlength="10" value="${esc(pendingOwn)}" autocomplete="off" autocapitalize="characters" autocorrect="off" spellcheck="false" aria-label="Eigen kamercode (3 tot 10 letters of cijfers)" style="text-transform:uppercase;letter-spacing:.15em;text-align:center;font-weight:700"><small class="muted">3 tot 10 letters of cijfers. Laat leeg voor een willekeurige code.</small></div>
      <div class="or"><span>${invited ? 'of doe mee met de code' : 'of doe mee met een code'}</span></div>
      <div class="field">
        <input id="code" placeholder="ABCD" maxlength="10" value="${esc(pendingCode)}" autocomplete="off" autocapitalize="characters" autocorrect="off" spellcheck="false" inputmode="text" enterkeyhint="go" aria-label="Kamercode" style="text-transform:uppercase;letter-spacing:.25em;text-align:center;font-weight:700">
        <button id="join" class="lg ${invited ? '' : 'sec'}">Deelnemen</button>
      </div>
      <button class="link" id="home-rules">📖 Hoe werkt het spel?</button>
    </div>`;
  document.getElementById('home-rules').onclick = openRules;
  const paintHomeAv = () => {
    const nm = pendingName.trim() || 'Speler';
    document.getElementById('homeav').innerHTML = avatar(nm, pendingAv);
    document.getElementById('homepick').innerHTML = avPicker(pendingAv, nm);
  };
  const name = () => {
    pendingName = document.getElementById('name').value.trim();
    localStorage.setItem('take5name', pendingName);
    return pendingName || 'Speler';
  };
  const own = document.getElementById('owncode');
  document.getElementById('own-toggle').onclick = () => {
    const w = document.getElementById('own-wrap');
    w.hidden = !w.hidden;
    document.getElementById('own-toggle').setAttribute('aria-expanded', !w.hidden);
    if (!w.hidden) own.focus();
  };
  own.oninput = () => {
    own.value = own.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10);
    pendingOwn = own.value;
  };
  own.onkeydown = (e) => { if (e.key === 'Enter') document.getElementById('create').click(); };
  document.getElementById('create').onclick = () => send({ t: 'create', name: name(), avatar: pendingAv, code: own.value.trim() });
  const back = document.getElementById('back-old');
  if (back) back.onclick = () => { session = oldSession; oldSession = null; send({ t: 'resume' }); };
  document.getElementById('join').onclick = () =>
    send({ t: 'join', name: name(), avatar: pendingAv, code: document.getElementById('code').value });
  const codeEl = document.getElementById('code');
  codeEl.oninput = () => {
    codeEl.value = codeEl.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10);
    pendingCode = codeEl.value;
  };
  document.getElementById('name').oninput = (e) => {
    pendingName = e.target.value;
    paintHomeAv();
  };
  document.getElementById('homepick').onclick = (e) => {
    const b = e.target.closest('[data-av]');
    if (!b) return;
    saveAv(+b.dataset.av);
    paintHomeAv();
  };
  // let op: een handler die `false` teruggeeft blokkeert de toets; daarom met accolades en zonder return
  codeEl.onkeydown = (e) => { if (e.key === 'Enter') document.getElementById('join').click(); };
}

/** Prijzen aan het eind van het spel, uit de statistieken die de server bijhoudt. Gelijke stand: iedereen krijgt hem. */
function awardsFor(players) {
  const defs = [
    ['💥', 'Grootste klap', (s) => s.biggest, 1, (n) => `pakte in één keer ${n} koeienkoppen`],
    ['🌧️', 'Pechvogel', (s) => s.takes, 2, (n) => `pakte ${n}× een rij`],
    ['6️⃣', 'Zesde-kaart-specialist', (s) => s.sixths, 1, (n) => `legde ${n}× de 6e kaart`],
    ['🍀', 'Schoonste speler', (s) => s.clean, 1, (n) => `${n} ${n === 1 ? 'ronde' : 'rondes'} zonder koeien`],
  ];
  const out = [];
  for (const [icon, title, get, min, text] of defs) {
    const vals = players.map((p) => get(p.stats || { takes: 0, biggest: 0, sixths: 0, clean: 0 }));
    const top = Math.max(...vals);
    if (top < min) continue;
    const winners = players.filter((_, i) => vals[i] === top);
    if (players.length > 1 && winners.length === players.length) continue; // iedereen gelijk: geen prijs
    out.push({ icon, title, names: winners.map((p) => p.name), detail: text(top) });
  }
  return out;
}

// Live stand: tijdens een ronde tellen de al gepakte punten mee (na afloop zit alles al in `score`)
let lastLeaders = '';
const liveTotal = (p) => p.score + (S.gamePhase === 'roundEnd' || S.gamePhase === 'gameOver' ? 0 : p.roundPoints);

function playersHtml(waiting) {
  const totals = S.players.map(liveTotal);
  const best = Math.min(...totals);
  const worst = Math.max(...totals);
  const leaders = worst > best ? S.players.filter((_, i) => totals[i] === best).map((p) => p.id).join(',') : '';
  const changed = leaders !== lastLeaders && !!leaders; // animatie alleen als de leider wisselt
  lastLeaders = leaders;
  const many = S.players.length > (innerWidth <= 560 ? 3 : 6); // veel spelers: raster onder elkaar i.p.v. wegscrollen
  return `<div class="players ${many ? 'many' : ''}">${S.players.map((p, i) => {
    const dot = !p.connected ? '' : waiting ? `<i class="dot ${p.hasChosen ? 'ok' : 'think'}"></i>` : '';
    const pct = Math.min(100, Math.round((totals[i] / S.targetScore) * 100));
    const leads = worst > best && totals[i] === best; // kroon: laagste stand (alleen als er verschil is)
    return `<div class="pl ${p.id === S.you ? 'me' : ''} ${p.connected ? '' : 'off'} ${leads ? 'lead' : ''}" data-pid="${p.id}">
      ${avatar(p.name, p.avatar, dot)}
      <span class="nm">${p.bot ? '<span class="bot-ic">🤖 </span>' : ''}${esc(p.name)}${leads ? ` <span class="crown ${changed ? 'new' : ''}">👑</span>` : ''}</span>
      <span class="sc"><b data-pid="${p.id}" data-score="${p.score}">${p.score}</b>${p.roundPoints && S.gamePhase !== 'roundEnd' && S.gamePhase !== 'gameOver' ? ` <span style="color:var(--t5)">+${p.roundPoints}</span>` : ''} ${cowSvg()}</span>
      <span class="bar"><i class="${pct >= 75 ? 'hi' : ''}" style="width:${pct}%"></i></span></div>`;
  }).join('')}</div>`;
}

function renderLobby() {
  setMain('lobby');
  const me = S.players.find((p) => p.id === S.you) || {};
  const waiting = S.players.filter((p) => !p.ready);
  const allReady = waiting.length === 0;
  const readyCount = S.players.length - waiting.length;
  document.documentElement.classList.remove('noscroll');
  lastSeq = 0;
  prev = { ...prev, round: 0, chosen: {}, revealKey: '', phase: '', over: false, myRow: false, scores: {} };
  selected = null;
  const host = S.hostId === S.you;
  app.innerHTML = `
    <section class="hero" style="padding-bottom:6px"><h1><span class="grad-text">Take 5!</span></h1></section>
    <div class="panel codebox">
      <div class="muted">Deel deze code met je vrienden</div>
      <div class="code" id="codebig" role="button" tabindex="0" title="Tik om de code te kopiëren" style="font-size:min(4.4rem, ${Math.max(7, Math.min(17.5, 100 / (S.code.length + 1.2))).toFixed(1)}vw)">${esc(S.code)}</div>
      <button class="sec" id="copy">🔗 ${navigator.share ? 'Deel uitnodiging' : 'Kopieer uitnodigingslink'}</button>
    </div>
    <div class="panel">
      <div class="row-flex"><h3>Spelers</h3><span class="tag">${S.players.length}/10</span>
        ${host ? `<span style="margin-left:auto" class="row-flex"><label class="muted botlvl" title="Hoe slim de bots spelen">🤖
          <select id="botlevel">${[['easy', 'Makkelijk'], ['normal', 'Normaal'], ['hard', 'Slim']].map(([v, l]) => `<option value="${v}" ${v === S.botLevel ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
          <button class="sec sm" id="bot">+ Bot</button></span>` : S.players.some((p) => p.bot) ? `<span class="tag" style="margin-left:auto">🤖 ${{ easy: 'Makkelijk', normal: 'Normaal', hard: 'Slim' }[S.botLevel] || 'Normaal'}</span>` : ''}</div>
      <div class="plist">${S.players.map((p) => `<div class="pcard ${p.id === S.you ? 'me' : ''} ${p.ready ? 'ready' : ''}">
        ${avatar(p.name, p.avatar)}
        <div class="pinfo">
          <div class="pname" title="${esc(p.name)}">${esc(p.name)}</div>
          <div class="ptags">${p.id === S.hostId ? '<span class="tag host">👑 Host</span>' : ''}${p.bot ? '<span class="tag">🤖 Bot</span>' : ''}${p.id === S.you ? '<span class="tag you">Jij</span>' : ''}<span class="rdy ${p.ready ? 'on' : ''}">${p.ready ? '✓ Ready' : 'Wacht…'}</span></div>
        </div>
        ${host && p.id !== S.you ? `<button class="sec sm kick" data-kick="${p.id}" title="Verwijder ${esc(p.name)} uit de kamer" aria-label="Verwijder ${esc(p.name)}">✕</button>` : ''}</div>`).join('')}</div>
    </div>
    <div class="panel">
      <div class="lbl">Jouw gezicht</div>${avPicker(me.avatar || 0, me.name).replace('class="avpick"', 'class="avpick lobbypick"')}
    </div>
    <div class="panel">
      <div class="row-flex">
        <button id="ready" class="lg ${me.ready ? 'on' : ''}">${me.ready ? '✓ Je bent ready' : 'Ik ben ready'}</button>
        <span class="muted">${readyCount}/${S.players.length} ready</span>
        ${host ? `<label class="muted" style="margin-left:auto">Eindscore&nbsp;
          <select id="target">${[30, 45, 66, 100].map((v) => `<option ${v === S.targetScore ? 'selected' : ''}>${v}</option>`).join('')}</select></label>` : ''}
      </div>
      ${host
        ? `<div class="row-flex" style="margin-top:12px"><button id="start" class="lg" ${allReady && S.players.length >= 2 ? '' : 'disabled'}>Start spel ▶</button>
           <span class="muted">${S.players.length < 2 ? 'Minimaal 2 spelers (voeg een bot toe)' : allReady ? 'Iedereen is ready!' : `Wachten op: ${esc(waiting.map((p) => p.name).join(', '))}`}</span></div>`
        : `<p class="muted" style="margin:12px 0 0">${allReady ? '⏳ Wachten tot de host het spel start…' : `Wachten op: ${esc(waiting.map((p) => p.name).join(', '))}`} (eindscore ${S.targetScore})</p>`}
    </div>
    <p style="text-align:center"><button class="sec sm" id="leave">Verlaat kamer</button></p>`;
  document.getElementById('copy').onclick = shareInvite;
  const cb = document.getElementById('codebig');
  const copyCode = () => (navigator.clipboard ? navigator.clipboard.writeText(S.code) : Promise.reject()).then(() => { toast('Code gekopieerd'); sfx.tick(); }, () => {});
  cb.onclick = copyCode;
  cb.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); copyCode(); } };
  document.getElementById('leave').onclick = () => send({ t: 'leave' });
  app.querySelector('.avpick').onclick = (e) => {
    const b = e.target.closest('[data-av]');
    if (!b) return;
    saveAv(+b.dataset.av);
    sfx.tick();
    send({ t: 'avatar', v: +b.dataset.av });
  };
  document.getElementById('ready').onclick = () => { sfx.tick(); buzz(10); send({ t: 'ready', v: !me.ready }); };
  if (host) {
    document.getElementById('bot').onclick = () => send({ t: 'addBot' });
    document.getElementById('botlevel').onchange = (e) => send({ t: 'botlevel', v: e.target.value });
    document.getElementById('start').onclick = () => send({ t: 'start' });
    document.getElementById('target').onchange = (e) => send({ t: 'target', v: +e.target.value });
    app.querySelectorAll('[data-kick]').forEach((b) => (b.onclick = () => send({ t: 'kick', id: b.dataset.kick })));
  }
}

/** Zoekt de grootste kaartmaat waarbij het spel precies in beeld past: nooit een scrollbalk in het spel.
 *  Telefoon: eerst het bord laten krimpen (tot 34), dan de hand (tot 42), pas dan het bord verder (tot 28).
 *  Gebruikt een zoekactie in plaats van kleine stapjes, want de hoogte springt als de tafel naar een tweede regel gaat. */
function fitGame() {
  const root = document.documentElement;
  root.classList.remove('noscroll');
  const dock = app.querySelector('.dock');
  const narrow = innerWidth <= 820; // telefoon/tablet: de hand (waar je op tikt) blijft groot
  const fitting = !(S && S.gamePhase === 'gameOver');
  const dpr = window.devicePixelRatio || 1;
  const snap = (v) => Math.floor(v * dpr) / dpr; // hele fysieke pixels
  const cap = Math.min(66, innerWidth * 0.135);
  const bwCap = snap(narrow ? Math.min(62, (innerWidth - 110) / 5.2) : cap * 0.8);
  const apply = (cw, bw) => {
    root.style.setProperty('--cw', cw + 'px');
    root.style.setProperty('--bw', bw + 'px');
    root.style.setProperty('--dock-h', (dock ? dock.offsetHeight + 6 : 16) + 'px');
  };
  const fits = () => root.scrollHeight <= innerHeight;
  // grootste waarde in [lo, hi] waarbij het past (hoger = altijd hoger); geeft lo terug als zelfs lo niet past
  const search = (lo, hi, set) => {
    set(lo);
    if (!fits()) return lo;
    let best = lo;
    for (let i = 0; i < 9 && hi - lo > 0.4; i++) {
      const mid = snap((lo + hi) / 2);
      if (mid <= lo) break;
      set(mid);
      if (fits()) { best = mid; lo = mid; } else hi = mid;
    }
    set(best);
    return best;
  };
  let cw = snap(cap);
  let bw = bwCap;
  apply(cw, bw);
  if (!fitting) return;
  if (!fits()) {
    if (narrow) {
      bw = search(Math.min(34, bwCap), bwCap, (v) => apply(cw, v));
      if (!fits()) {
        bw = Math.min(34, bwCap);
        cw = search(42, cw, (v) => apply(v, bw));
        if (!fits()) { cw = 42; bw = search(28, bw, (v) => apply(42, v)); }
      }
    } else {
      cw = search(30, cw, (v) => apply(v, snap(v * 0.8)));
    }
  }
  if (fits()) root.classList.add('noscroll');
}
addEventListener('resize', () => { if (app.classList.contains('game') && S) fitGame(); });

function renderGame() {
  setMain('game');
  const g = S.gamePhase;
  const name = (id) => (S.players.find((p) => p.id === id) || {}).name || '?';
  const ev = S.lastEvent;
  const first = prev.code !== S.code;
  const anim = !first && !reduced();
  const fresh = !!ev && ev.seq !== lastSeq;
  if (ev) lastSeq = ev.seq;
  const needMyRow = g === 'chooseRow' && S.waitingFor === S.you;
  const newRound = !first && S.round !== prev.round && g === 'choosing';

  // posities van de oude rij vastleggen, vóór de DOM wordt vervangen (voor de "rij nemen"-animatie)
  let takenRects = null;
  if (anim && fresh && ev.taken) {
    takenRects = [...app.querySelectorAll(`.brow[data-row="${ev.row}"] .card:not(.empty)`)].map((e) => e.getBoundingClientRect());
  }

  const phone = innerWidth <= 560; // op een telefoon: Speel-knop in de statusregel i.p.v. een extra rij onderaan
  let status = '';
  let alert = false;
  if (g === 'choosing') {
    if (S.myChoice) status = 'Gekozen — even wachten…';
    else if (selected !== null && S.hand.includes(selected)) status = phone ? 'Tik nogmaals om te spelen' : 'Klik nogmaals of druk Enter om te spelen';
    else status = phone ? 'Kies een kaart' : 'Kies een kaart uit je hand';
  }
  else if (g === 'resolving') status = 'Kaarten worden neergelegd…';
  else if (g === 'chooseRow') {
    alert = needMyRow;
    status = needMyRow ? 'Te laag! Kies een rij om te nemen' : `${esc(name(S.waitingFor))} moet een rij kiezen…`;
  } else if (g === 'roundEnd') status = 'Ronde voorbij — volgende start zo…';
  else if (g === 'gameOver') status = '🏆 Spel afgelopen!';

  let evText = '';
  if (ev) {
    if (ev.type === 'sixth') evText = `${esc(name(ev.playerId))} legt de 6e kaart en neemt ${ev.points} ${cowSvg()}`;
    else if (ev.type === 'take') evText = `${esc(name(ev.playerId))} neemt een rij: ${ev.points} ${cowSvg()}`;
  }

  const rowsHtml = S.rows.map((row, i) => {
    const cls = ['brow', needMyRow ? 'pick' : '', row.length >= 5 ? 'full' : '', ev && ev.row === i ? 'last' : ''].join(' ');
    let cells = '';
    for (let k = 0; k < 5; k++) {
      cells += row[k] !== undefined
        ? cardHtml(row[k], anim && fresh && ev.row === i && row[k] === ev.card ? 'fly' : '')
        : '<div class="card empty"></div>';
    }
    return `<div class="${cls}" data-row="${i}"><span class="lane">${i + 1}</span>${cells}<span class="tot">${cowSvg()} ${sum(row)}</span></div>`;
  }).join('');

  // tafel: tijdens kiezen gesloten kaarten, daarna omgedraaid op volgorde
  const revealKey = S.turnCards.map((t) => t.card).join(',');
  const freshReveal = anim && revealKey && revealKey !== prev.revealKey;
  let tray = '';
  if (g === 'choosing') {
    tray = `<div class="tray">${S.players.map((p) => {
      const inner = p.id === S.you && S.myChoice
        ? cardHtml(S.myChoice, 'sm mine')
        : p.hasChosen ? cardBack(p.id) : '<div class="card sm empty"></div>';
      return `<div class="it">${inner}<span class="who">${esc(p.name)}</span></div>`;
    }).join('')}</div>`;
  } else if (S.turnCards.length) {
    tray = `<div class="tray">${S.turnCards.map((t, i) => {
      const now = i === S.cursor && !t.done;
      const cls = `sm ${freshReveal ? 'flipin' : ''}`;
      const style = freshReveal ? ` style="animation-delay:${i * 90}ms"` : '';
      return `<div class="it ${t.done ? 'done' : ''} ${now ? 'now' : ''}" ${style}>${cardHtml(t.card, cls)}<span class="who">${esc(name(t.playerId))}</span></div>`;
    }).join('')}</div>`;
  }

  const canPlay = g === 'choosing' && !S.myChoice;
  const handCards = S.hand.filter((c) => c !== S.myChoice);
  const handHtml = handCards.length
    ? `<div class="hand ${canPlay ? '' : 'locked'}">${handCards.map((c, i) =>
      cardHtml(c, `${c === selected ? 'sel' : ''} ${newRound ? 'deal' : ''}`).replace('<div class="card', `<div style="${newRound ? `animation-delay:${i * 55}ms` : ''}" class="card`)).join('')}</div>`
    : '';

  let over = '';
  if (g === 'gameOver') {
    const rank = S.players.slice().sort((a, b) => a.score - b.score);
    const awards = awardsFor(S.players);
    over = `<div class="panel" style="margin-top:14px"><h2 class="grad-text" style="font-size:1.8rem">🏆 ${S.winners.map((id) => esc(name(id))).join(' & ')} wint!</h2>
      <div class="podium">${rank.map((p, i) => `<div class="prow ${S.winners.includes(p.id) ? 'win' : ''}"><span class="rk">${i + 1}</span>${avatar(p.name, p.avatar)}<span class="nm">${esc(p.name)}</span><span class="pts">${p.score} ${cowSvg()}</span></div>`).join('')}</div>
      ${awards.length ? `<div class="rl-title">Prijzen</div><div class="awards">${awards.map((a, i) => `<div class="award" style="--i:${i}"><span class="aw-ic">${a.icon}</span><span class="aw-t">${a.title}</span><b class="aw-n">${a.names.map(esc).join(' & ')}</b><small>${a.detail}</small></div>`).join('')}</div>` : ''}
      ${S.hostId === S.you ? '<button id="rematch" class="lg">Revanche! ↺</button><p class="muted" style="margin:8px 0 0">Zelfde groep, meteen opnieuw. Wie er nog is staat al op ready.</p>' : '<p class="muted">Wachten op de host…</p>'}</div>`;
  }

  // tussenstand tijdens de pauze tussen twee rondes
  const freshRoundEnd = g === 'roundEnd' && prev.phase !== 'roundEnd' && !first;
  let board = '';
  if (g === 'roundEnd') {
    const worst = Math.max(...S.players.map((p) => p.roundPoints));
    const ranked = S.players.slice().sort((a, b) => a.score - b.score);
    const left = Math.max(0, Math.ceil((S.deadline - serverNow()) / 1000));
    board = `<div class="rscore"><div class="rs-card">
      <div class="rs-head"><h3>Tussenstand</h3><span class="pill">na ronde ${S.round}</span></div>
      <div class="rs-list">${ranked.map((p, i) => {
        const before = p.score - p.roundPoints;
        const pct = (v) => Math.min(100, Math.round((v / S.targetScore) * 100));
        const tag = p.roundPoints === 0 ? '<span class="rs-tag good">schoon! 🎉</span>'
          : p.roundPoints === worst && worst > 0 ? '<span class="rs-tag bad">meeste koeien</span>' : '';
        return `<div class="rs-row ${i === 0 ? 'lead' : ''} ${p.id === S.you ? 'me' : ''}" style="--i:${i}">
          <span class="rk">${i === 0 ? '👑' : i + 1}</span>${avatar(p.name, p.avatar)}
          <span class="nm">${esc(p.name)}${tag}</span>
          <span class="add ${p.roundPoints ? '' : 'zero'}">+${p.roundPoints}</span>
          <b class="tot" data-from="${freshRoundEnd ? before : p.score}" data-to="${p.score}">${freshRoundEnd ? before : p.score}</b>
          <span class="bar"><i class="${pct(p.score) >= 75 ? 'hi' : ''}" data-w="${pct(p.score)}" style="width:${freshRoundEnd ? pct(before) : pct(p.score)}%"></i></span>
        </div>`;
      }).join('')}</div>
      <div class="rs-foot">Volgende ronde start over <b id="rcount">${left}</b>s</div>
    </div></div>`;
  }

  const secs = S.deadline && (g === 'choosing' || needMyRow) ? Math.max(0, Math.round((S.deadline - serverNow()) / 1000)) : null;

  const playBtn = (cls, label) => `<button id="play" class="${cls}" ${selected && canPlay ? '' : 'disabled'} ${canPlay ? '' : 'style="visibility:hidden" tabindex="-1"'}>${label}</button>`;

  app.innerHTML = `
    <div class="topbar">
      <span class="pill"><b>Ronde ${S.round}</b></span>
      <span class="pill">eindigt bij ${S.targetScore} ${cowSvg()}</span>
      <span class="pill" style="margin-left:auto"><span class="lbl">Kamer </span>${S.code}</span>
      <button class="sec sm" id="quit" title="${S.hostId === S.you ? 'Stop spel' : 'Verlaat spel'}">${S.hostId === S.you ? '⏹' : '🚪'}<span class="lbl"> ${S.hostId === S.you ? 'Stop spel' : 'Verlaat spel'}</span></button>
      <span class="pill timer ${secs !== null && secs <= 10 ? 'hot' : ''}" id="timer" ${secs === null ? 'style="visibility:hidden"' : ''}>⏱ ${secs ?? 0}s</span>
    </div>
    ${playersHtml(g === 'choosing')}
    <div class="status"><span class="main ${alert ? 'alert' : ''}">${status}</span>${evText ? `<span class="sub">${evText}</span>` : ''}${phone && S.hand.length ? playBtn('sm', selected ? `Speel ${selected}` : 'Speel') : ''}</div>
    <div class="stage"><div class="board">${rowsHtml}</div>
    ${tray || '<div class="tray"></div>'}</div>
    ${over}
    ${board}
    ${S.hand.length ? `<div class="dock"><div class="inner">
      ${phone ? '' : playBtn('lg', selected ? `Speel ${selected}` : 'Kies een kaart')}
      ${handHtml}</div></div>` : ''}`;

  fitGame();
  rehide();
  if (S.myChoice === null && selected !== null && !S.hand.includes(selected)) selected = null;
  if (canPlay) {
    app.querySelectorAll('.hand .card').forEach((el) => {
      el.onclick = () => {
        const card = +el.dataset.card;
        if (selected === card) { playSelected(); return; } // nogmaals tikken = spelen
        selected = card; sfx.tick(); buzz(8);
        renderGame();
      };
    });
  }
  const pb = document.getElementById('play');
  if (pb && canPlay) pb.onclick = () => playSelected();
  if (needMyRow) app.querySelectorAll('.brow').forEach((el) => (el.onclick = () => { buzz(15); send({ t: 'pickRow', row: +el.dataset.row }); }));
  const rm = document.getElementById('rematch');
  if (rm) rm.onclick = () => send({ t: 'rematch' });
  const q = document.getElementById('quit');
  if (q) q.onclick = () => {
    const host = S.hostId === S.you;
    if (confirm(host ? 'Het spel stoppen voor alle spelers?' : 'Het spel verlaten? Een bot neemt jouw plek over.')) {
      send({ t: host ? 'stop' : 'leave' });
    }
  };

  // ---- animaties en geluid ----
  if (anim) {
    // wie heeft er net gekozen? kaart vliegt naar de tafel
    for (const p of S.players) {
      if (g !== 'choosing' || !p.hasChosen || prev.chosen[p.id]) continue;
      if (p.id === S.you) {
        const slot = app.querySelector(`.tray .it .card.mine`);
        if (slot && playRect) {
          fly(elFrom(cardHtml(S.myChoice, 'sm')), playRect, slot, { dur: 620, rot: 0, lift: -10, sel: '.tray .it .card.mine', onland: () => { sfx.land(); buzz(14); } });
          sfx.whoosh();
        }
        playRect = null;
      } else {
        const slot = app.querySelector(`.tray .card.back[data-pid="${p.id}"]`);
        const av = app.querySelector(`.pl[data-pid="${p.id}"] .avatar`);
        if (slot && av) {
          const r = av.getBoundingClientRect();
          fly(elFrom(cardBack(p.id)), { left: r.left, top: r.top, width: r.width }, slot, { dur: 600, rot: 10, lift: 8, sel: `.tray .card.back[data-pid="${p.id}"]`, onland: () => sfx.tick() });
        }
      }
    }
    // omdraaien
    if (freshReveal) S.turnCards.forEach((_, i) => sfx.flip(i * 0.09));
    // nieuwe ronde delen / mijn beurt
    if (newRound) { for (let i = 0; i < Math.min(S.hand.length, 10); i++) sfx.flip(i * 0.055); sfx.ding(); }
    // kaart legt zich op de rij
    if (fresh && ev.card && (ev.type === 'place' || ev.type === 'sixth' || ev.type === 'take')) {
      const sel = `.brow[data-row="${ev.row}"] .card[data-card="${ev.card}"]`;
      const target = app.querySelector(sel);
      if (target) {
        const src = app.querySelector(`.tray .card[data-card="${ev.card}"]`);
        const tr = target.getBoundingClientRect();
        const from = src ? src.getBoundingClientRect() : { left: innerWidth / 2 - tr.width / 2, top: innerHeight + 30, width: tr.width };
        const ghost = target.cloneNode(true);
        ghost.classList.remove('fly');
        if (ev.taken) {
          // valt van hoog, klap, dan pas gaat de rij naar de speler; alles schaalt met de punten
          const L = lvlOf(ev.points);
          const k = strength(L);
          const dur = 760 + 70 * k; // de kaart valt rustiger op de rij als er punten gepakt worden (spanning)
          fly(ghost, from, target, {
            sel, dur, slam: k, z: 32, lift: -(30 + k * 24), rot: -6 - k * 3,
            onland: (el) => impact(L, (el || target).getBoundingClientRect(), name(ev.playerId), ev.seq * 31 + ev.card, ev.type),
          });
          sfx.whoosh();
          takeRow(ev, takenRects, dur + 40, L);
        } else {
          fly(ghost, from, target, { sel, onland: () => { sfx.land(); buzz(12); } });
          sfx.whoosh();
        }
      }
    }
    if (freshRoundEnd) {
      sfx.ding();
      app.querySelectorAll('.rs-row').forEach((row, i) => {
        const to = +row.querySelector('.tot').dataset.to;
        const el = row.querySelector('.tot');
        const from = +el.dataset.from;
        const bar = row.querySelector('.bar i');
        setTimeout(() => {
          bar.style.width = bar.dataset.w + '%';
          const t0 = performance.now();
          const step = (t) => {
            const k = Math.min(1, (t - t0) / 1100);
            el.textContent = Math.round(from + (to - from) * (1 - Math.pow(1 - k, 3)));
            if (k < 1 && el.isConnected) requestAnimationFrame(step);
          };
          requestAnimationFrame(step);
          if (to !== from) sfx.score(i);
        }, 500 + i * 120);
      });
    }
    if (needMyRow && !prev.myRow) { sfx.alert(); buzz([60, 60, 60]); }
    if (g === 'gameOver' && !prev.over) { sfx.win(); confetti([...S.code].reduce((h, ch) => h * 31 + ch.charCodeAt(0), 7) + S.round); buzz([40, 40, 40, 40, 120]); }
  }
  if (first && g === 'choosing') { /* niets: geen animatie bij herladen */ }

  tweenScores();
  prev = {
    ...prev, code: S.code, round: S.round, phase: g, over: g === 'gameOver', myRow: needMyRow,
    revealKey: revealKey || (g === 'choosing' ? '' : prev.revealKey),
    chosen: Object.fromEntries(S.players.map((p) => [p.id, g === 'choosing' && p.hasChosen])),
  };
}

function playSelected() {
  if (selected === null || !S || S.gamePhase !== 'choosing' || S.myChoice) return;
  const el = app.querySelector('.hand .card.sel');
  playRect = el ? el.getBoundingClientRect() : null;
  const card = selected;
  selected = null;
  // meteen reageren: kaart ligt direct op tafel, het antwoord van de server volgt
  S = { ...S, myChoice: card, players: S.players.map((p) => (p.id === S.you ? { ...p, hasChosen: true } : p)) };
  renderGame();
  send({ t: 'play', card });
}

// timer-weergave bijwerken
setInterval(() => {
  const el = document.getElementById('timer');
  if (S && S.deadline && el) {
    const s = Math.max(0, Math.round((S.deadline - serverNow()) / 1000));
    el.textContent = `⏱ ${s}s`;
    el.classList.toggle('hot', s <= 10);
  }
  const rc = document.getElementById('rcount');
  if (S && S.deadline && rc) rc.textContent = Math.max(0, Math.ceil((S.deadline - serverNow()) / 1000));
}, 500);


// ---------- chat (staat buiten #app, zodat typen nooit onderbroken wordt door hertekenen) ----------
const chatBtn = document.createElement('button');
chatBtn.id = 'chatbtn';
chatBtn.className = 'sec';
chatBtn.hidden = true;
chatBtn.setAttribute('aria-label', 'Chat');
chatBtn.innerHTML = '💬<i id="chatbadge" hidden></i>';
const chatBox = document.createElement('div');
chatBox.id = 'chatbox';
chatBox.hidden = true;
chatBox.innerHTML = `<div class="ch-head"><b>Chat</b><button class="sec sm" id="chatclose" aria-label="Sluiten">✕</button></div>
  <div class="ch-list" id="chatlist" aria-live="polite"></div>
  <div class="ch-quick" id="chatquick"></div>
  <form class="ch-form" id="chatform" autocomplete="off"><input id="chatinput" maxlength="200" placeholder="Typ een bericht…" enterkeyhint="send" autocomplete="off"><button type="submit">Stuur</button></form>`;
document.body.append(chatBtn, chatBox);
let chatOpen = false;
let chatSeen = 0; // hoogste bericht dat de gebruiker heeft gezien
let chatLast = -1;
let chatInit = false;
const QUICK = ['😂', '😭', '👏', '🔥', 'Boem!', 'Sukkel 😅', 'GG'];
const REACTS = ['😂', '😭', '👏', '🔥']; // losse emoji zweven voor iedereen in beeld
let reactSeen = -1;

function floatEmoji(pid, emoji) {
  if (reduced()) return;
  const av = app.querySelector(`.pl[data-pid="${pid}"] .avatar`);
  const r = av ? av.getBoundingClientRect() : { left: innerWidth / 2 - 16, top: innerHeight * 0.55, width: 32, height: 32 };
  const copies = prefs.fx ? 3 : 1;
  for (let i = 0; i < copies; i++) {
    const e = document.createElement('div');
    e.className = 'react';
    e.textContent = emoji;
    e.style.left = r.left + r.width / 2 + (i - (copies - 1) / 2) * 26 + 'px';
    e.style.top = r.top + r.height + 'px';
    e.style.animationDelay = i * 130 + 'ms';
    e.style.setProperty('--sway', (i % 2 ? 1 : -1) * (14 + i * 6) + 'px');
    document.body.appendChild(e);
    e.addEventListener('animationend', () => e.remove());
  }
  sfx.tick();
}
const chatList = chatBox.querySelector('#chatlist');
chatBox.querySelector('#chatquick').innerHTML = QUICK.map((q) => `<button type="button" class="sec sm">${q}</button>`).join('');
const chatInput = chatBox.querySelector('#chatinput');

function chatRender(list) {
  const stick = chatList.scrollHeight - chatList.scrollTop - chatList.clientHeight < 60;
  chatList.innerHTML = list.length
    ? list.map((m) => {
      const mine = S && m.id === S.you;
      return `<div class="ch-msg ${mine ? 'mine' : ''}"><span class="ch-name" style="--h:${hue(m.name)}">${esc(m.name)}</span><span class="ch-text">${esc(m.text)}</span></div>`;
    }).join('')
    : '<div class="muted ch-empty">Nog geen berichten. Zeg iets liefs (of niet) 😏</div>';
  if (stick) chatList.scrollTop = chatList.scrollHeight;
}

function chatBadge(n) {
  const b = document.getElementById('chatbadge');
  b.hidden = !n;
  b.textContent = n > 9 ? '9+' : n;
}

function chatUpdate(list) {
  chatBtn.hidden = !session || !S;
  if (chatBtn.hidden) { if (chatOpen) chatToggle(false); return; }
  const top = list.length ? list[list.length - 1].n : 0;
  if (!chatInit) chatSeen = top; // bij (her)laden zijn oude berichten niet 'nieuw'
  if (reactSeen < 0) reactSeen = top; // oude berichten niet opnieuw laten zweven
  for (const m of list) {
    if (m.n > reactSeen && REACTS.includes(m.text)) floatEmoji(m.id, m.text);
  }
  reactSeen = Math.max(reactSeen, top);
  if (top === chatLast) return;
  const fresh = list.filter((m) => m.n > chatSeen && !(S && m.id === S.you));
  if (chatInit && fresh.length && !chatOpen) sfx.tick();
  chatInit = true;
  chatLast = top;
  chatRender(list);
  if (chatOpen) { chatSeen = top; chatBadge(0); } else chatBadge(chatInit ? fresh.length : 0);
}

function chatToggle(open = !chatOpen) {
  chatOpen = open;
  chatBox.hidden = !open;
  document.body.classList.toggle('chat-open', open);
  if (open) {
    chatSeen = chatLast > 0 ? chatLast : 0;
    chatBadge(0);
    chatList.scrollTop = chatList.scrollHeight;
    if (innerWidth > 560) chatInput.focus();
  }
}

function chatReset() {
  chatSeen = 0; chatLast = -1; chatInit = false; reactSeen = -1; chatList.innerHTML = '';
  chatBadge(0); chatBtn.hidden = true; chatToggle(false);
}

function chatSend(text) {
  text = String(text || '').trim();
  if (!text || !session) return;
  chatInput.value = '';
  send({ t: 'chat', text });
}

chatBtn.onclick = () => chatToggle();
chatBox.querySelector('#chatclose').onclick = () => chatToggle(false);
chatBox.querySelector('#chatform').onsubmit = (e) => { e.preventDefault(); chatSend(chatInput.value); };
chatBox.querySelector('#chatquick').onclick = (e) => { const b = e.target.closest('button'); if (b) chatSend(b.textContent); };
addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { if (modalEl) closeModal(); else if (chatOpen) chatToggle(false); return; }
  gameKeys(e);
  if (e.key === 'Tab' && modalEl) { // focus blijft in het venster
    const f = [...modalEl.querySelectorAll('button, [href], input, select')].filter((x) => !x.disabled && x.offsetParent !== null);
    if (!f.length) return;
    const first = f[0], last = f[f.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }
});

// ---------- toetsenbord: ← → kiezen, Enter spelen, 1-4 rij kiezen ----------
function gameKeys(e) {
  if (modalEl || e.metaKey || e.ctrlKey || e.altKey || !S || S.phase !== 'game') return;
  const tag = (e.target && e.target.tagName) || '';
  if (['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON'].includes(tag)) return;
  if (S.gamePhase === 'chooseRow' && S.waitingFor === S.you && /^[1-4]$/.test(e.key)) {
    e.preventDefault(); buzz(15); send({ t: 'pickRow', row: +e.key - 1 }); return;
  }
  if (S.gamePhase !== 'choosing' || S.myChoice !== null) return;
  const hand = S.hand.filter((c) => c !== S.myChoice);
  if (!hand.length) return;
  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    e.preventDefault();
    const i = hand.indexOf(selected);
    selected = hand[i < 0 ? (e.key === 'ArrowLeft' ? hand.length - 1 : 0) : Math.max(0, Math.min(hand.length - 1, i + (e.key === 'ArrowLeft' ? -1 : 1)))];
    sfx.tick();
    renderGame();
    const el = app.querySelector('.hand .card.sel');
    if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest', inline: 'center' });
  } else if ((e.key === 'Enter' || e.key === ' ') && selected !== null) {
    e.preventDefault();
    playSelected();
  }
}

// ---------- vensters: instellingen en uitleg ----------
let modalEl = null;
let modalPrevFocus = null;
function openModal(title, html, onMount) {
  closeModal();
  modalPrevFocus = document.activeElement;
  modalEl = document.createElement('div');
  modalEl.className = 'modal';
  modalEl.innerHTML = `<div class="modal-card" role="dialog" aria-modal="true" aria-label="${esc(title)}">
    <div class="modal-head"><h3>${esc(title)}</h3><button class="sec sm" data-close aria-label="Sluiten">✕</button></div>
    <div class="modal-body">${html}</div></div>`;
  modalEl.addEventListener('click', (e) => { if (e.target === modalEl || e.target.closest('[data-close]')) closeModal(); });
  document.body.appendChild(modalEl);
  document.body.classList.add('modal-open');
  if (onMount) onMount(modalEl);
  modalEl.querySelector('[data-close]').focus();
}
function closeModal() {
  if (!modalEl) return;
  modalEl.remove();
  modalEl = null;
  document.body.classList.remove('modal-open');
  if (modalPrevFocus && modalPrevFocus.focus) modalPrevFocus.focus();
}

const TOGGLES = [
  ['xmas', '🎄', 'Kerstsfeer', 'Sneeuw, kerstmutsen, lichtjes en een rondvliegende kerstman'],
  ['sound', '🔊', 'Geluid', 'Klappen, omdraaien en de fanfare'],
  ['shouts', '🗣️', 'Spotkreten', 'De brutale teksten bij een zware klap'],
  ['fx', '💥', 'Schudden en flitsen', 'Schermschudden, rode flits en vonken'],
  ['vibrate', '📳', 'Trillen', 'Alleen op telefoons'],
  ['wake', '🌙', 'Scherm aan houden', 'Je scherm gaat niet uit tijdens het spel'],
];

function openSettings() {
  const rows = TOGGLES.map(([k, ic, name, desc]) => `<div class="set-row"><span class="set-ic">${ic}</span>
    <span class="set-txt"><b>${name}</b><small>${desc}</small></span>
    <button class="switch" role="switch" data-pref="${k}" aria-checked="${prefs[k]}" aria-label="${name}"><i></i></button></div>`).join('');
  openModal('Instellingen', `${rows}
    <div class="set-actions">
      <button class="sec" id="set-rules">📖 Hoe werkt het spel?</button>
      ${session && S ? '<button class="sec" id="set-share">🔗 Nodig iemand uit</button>' : ''}
    </div>`, (m) => {
    m.querySelectorAll('[data-pref]').forEach((b) => (b.onclick = () => {
      const k = b.dataset.pref;
      prefs[k] = !prefs[k];
      b.setAttribute('aria-checked', prefs[k]);
      if (k === 'sound' && prefs.sound) sfx.tick();
      if (k === 'vibrate' && prefs.vibrate) buzz(30);
      if (k === 'wake') wakeSync();
      if (k === 'xmas') xmasSync();
    }));
    m.querySelector('#set-rules').onclick = openRules;
    const sh = m.querySelector('#set-share');
    if (sh) sh.onclick = () => { closeModal(); shareInvite(); };
  });
}

function openRules() {
  const legend = [[1, '1 koe'], [15, '2 koeien'], [20, '3 koeien'], [33, '5 koeien'], [55, '7 koeien']]
    .map(([n, t]) => `<div class="rl-card">${cardHtml(n, 'sm').replace('<div class="card', '<div style="--w:46px" class="card')}<small>${t}</small></div>`).join('');
  openModal('Hoe werkt het spel?', `<ol class="rules">
    <li><b>Doel:</b> zo weinig mogelijk koeienkoppen ${cowSvg()} pakken. Wie het laagst staat als iemand de eindscore haalt, wint.</li>
    <li><b>Elke beurt</b> kies je <i>geheim</i> één kaart. Als iedereen gekozen heeft, worden alle kaarten omgedraaid en van <b>laag naar hoog</b> neergelegd.</li>
    <li>Een kaart gaat op de rij waarvan de <b>laatste kaart het dichtstbij en lager</b> is dan jouw kaart.</li>
    <li><b>De zesde kaart:</b> leg jij de zesde kaart in een rij? Dan pak je de 5 kaarten en jouw kaart begint de rij opnieuw. Au!</li>
    <li><b>Te lage kaart:</b> past je kaart nergens? Dan kies je zelf een rij om te pakken (liefst een met weinig koeien).</li>
    <li>Na 10 beurten telt de ronde. De koeienkoppen op de kaarten die je pakte tellen als strafpunten.</li>
  </ol>
  <div class="rl-title">Koeienkoppen per kaart</div>
  <div class="rl-legend">${legend}</div>
  <p class="muted rl-note">Eindigt op 5 = 2 · eindigt op 0 = 3 · dubbel getal (11, 22…) = 5 · de 55 = 7 · de rest = 1.</p>
  <p class="muted rl-note"><b>Tip:</b> tik op een kaart in je hand om hem te kiezen en tik nog een keer om hem te spelen.</p>
  ${canHover ? '<p class="muted rl-note"><b>Toetsenbord:</b> ← → kaart kiezen · Enter speelt · bij een te lage kaart kies je de rij met 1–4.</p>' : ''}`);
}

function shareInvite() {
  if (!S) return;
  const url = `${location.origin}/?code=${S.code}`;
  const text = `Doe mee met Take 5! Kamercode ${S.code}`;
  if (navigator.share) {
    navigator.share({ title: 'Take 5!', text, url }).catch(() => {});
  } else {
    (navigator.clipboard ? navigator.clipboard.writeText(url) : Promise.reject()).then(() => toast('Link gekopieerd'), () => prompt('Kopieer link', url));
  }
}

const menuBtn = document.createElement('button');
menuBtn.id = 'menubtn';
menuBtn.className = 'sec';
menuBtn.setAttribute('aria-label', 'Instellingen');
menuBtn.title = 'Instellingen en uitleg';
menuBtn.textContent = '⚙️';
menuBtn.onclick = openSettings;
document.body.appendChild(menuBtn);

// ---------- verbinding, achtergrond, scherm aan, titel ----------
const connEl = document.createElement('div');
connEl.id = 'conn';
connEl.setAttribute('role', 'status');
connEl.hidden = true;
connEl.textContent = '📡 Geen verbinding — we proberen het opnieuw…';
document.body.appendChild(connEl);
let netFails = 0;
function netFail() {
  netFails++;
  if (netFails >= 2 && session) connEl.hidden = false;
}
function netOk() {
  netFails = 0;
  connEl.hidden = true;
}

let wakeLock = null;
async function wakeSync() {
  const want = prefs.wake && !document.hidden && S && S.phase === 'game' && S.gamePhase !== 'gameOver' && 'wakeLock' in navigator;
  try {
    if (want && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } else if (!want && wakeLock) {
      await wakeLock.release();
      wakeLock = null;
    }
  } catch { wakeLock = null; }
}

const BASE_TITLE = document.title;
function titleSync() {
  const myTurn = S && S.phase === 'game' && ((S.gamePhase === 'choosing' && S.myChoice === null) || (S.gamePhase === 'chooseRow' && S.waitingFor === S.you));
  document.title = document.hidden && myTurn ? '🔔 Jouw beurt! · Take 5' : BASE_TITLE;
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) schedulePoll(0); // meteen bijwerken als je terugkomt
  wakeSync();
  titleSync();
});

// ---------- kerstsfeer: sneeuw, lichtjes, kerstbomen en kerstmannen, een rondvliegende slee ----------
// Sneeuwgrond met emoji: die zijn professioneel getekend en veel levendiger dan zelfgetekende figuurtjes.
// [emoji, links%, grootte px, animatie, duur s, vertraging s]
const GROUND = [['🎁', 3, 26, 'hop', 7, 0.5], ['🎄', 9, 60, 'sway', 5.2, 0], ['🎅', 21, 52, 'wave', 3.6, 0.3], ['🎄', 32, 42, 'sway', 4.6, 1.1], ['⛄', 44, 46, 'wobble', 4.2, 0.7],
  ['🎁', 56, 28, 'hop', 8, 2.5], ['🎄', 63, 48, 'sway', 5.6, 0.6], ['🎅', 76, 52, 'wave', 3.9, 1.4], ['🎄', 87, 64, 'sway', 5, 0.2], ['🎁', 96, 24, 'hop', 6.5, 3.5]];
const SPARKLES = [[14, 46, 0], [38, 34, 0.9], [68, 40, 1.6], [90, 52, 0.4]];
const xm = { cv: null, ctx: null, flakes: [], raf: 0, last: 0, flyTimer: 0 };

function xmasDom() {
  if (xm.cv) return;
  xm.cv = document.createElement('canvas');
  xm.cv.id = 'snow';
  xm.cv.setAttribute('aria-hidden', 'true');
  xm.ctx = xm.cv.getContext('2d');
  const lights = document.createElement('div');
  lights.id = 'lights';
  lights.setAttribute('aria-hidden', 'true');
  const ground = document.createElement('div');
  ground.id = 'ground';
  ground.setAttribute('aria-hidden', 'true');
  ground.innerHTML = GROUND.map(([e, l, s, a, d, dl]) => `<span class="e" style="left:${l}%;--s:${s}px;--a:${a};--d:${d}s;--dl:-${dl}s">${e}</span>`).join('')
    + SPARKLES.map(([l, y, dl]) => `<span class="sparkle" style="left:${l}%;--y:${y}px;--dl:-${dl}s">✨</span>`).join('');
  document.body.prepend(xm.cv);
  document.body.append(lights);
  app.after(ground); // na #app: zo kan het spelscherm de grond verbergen (#app.game ~ #ground)
}

let flakeSprite = null;
function snowSprite() {
  if (flakeSprite) return flakeSprite;
  flakeSprite = document.createElement('canvas');
  flakeSprite.width = flakeSprite.height = 48;
  const g = flakeSprite.getContext('2d');
  const grad = g.createRadialGradient(24, 24, 0, 24, 24, 24);
  grad.addColorStop(0, 'rgba(255,255,255,1)');
  grad.addColorStop(0.35, 'rgba(255,255,255,.85)');
  grad.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 48, 48);
  return flakeSprite;
}

function snowResize() {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  xm.cv.width = innerWidth * dpr;
  xm.cv.height = innerHeight * dpr;
  xm.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const n = Math.round(Math.min(120, Math.max(50, (innerWidth * innerHeight) / 12000)));
  while (xm.flakes.length < n) {
    const z = Math.random(); // 0 = ver weg (klein, traag, vaag), 1 = dichtbij (groot, snel, zacht)
    xm.flakes.push({ x: Math.random() * innerWidth, y: Math.random() * innerHeight, z, r: 2 + z * z * 7, vy: 16 + z * 52, ph: Math.random() * 6.28, a: 0.3 + z * 0.55 });
  }
  xm.flakes.length = n;
}

function snowTick(t) {
  xm.raf = requestAnimationFrame(snowTick);
  const dt = Math.min(0.05, (t - (xm.last || t)) / 1000);
  xm.last = t;
  const ctx = xm.ctx;
  const sp = snowSprite();
  const wind = Math.sin(t / 5200) * 16 + Math.sin(t / 1700) * 5; // zachte, wisselende wind
  ctx.clearRect(0, 0, innerWidth, innerHeight);
  for (const f of xm.flakes) {
    f.y += f.vy * dt;
    f.ph += dt * (0.8 + f.z);
    f.x += (Math.sin(f.ph) * 12 + wind * (0.4 + f.z)) * dt;
    if (f.y > innerHeight + 10) { f.y = -10; f.x = Math.random() * innerWidth; }
    if (f.x > innerWidth + 10) f.x = -10;
    if (f.x < -10) f.x = innerWidth + 10;
    ctx.globalAlpha = f.a;
    ctx.drawImage(sp, f.x - f.r, f.y - f.r, f.r * 2, f.r * 2);
  }
}

function snowStart() {
  if (xm.raf || reduced() || document.hidden) return;
  snowResize();
  xm.last = 0;
  xm.raf = requestAnimationFrame(snowTick);
}
function snowStop() {
  cancelAnimationFrame(xm.raf);
  xm.raf = 0;
  if (xm.ctx) xm.ctx.clearRect(0, 0, innerWidth, innerHeight);
}

/** Af en toe vliegt de kerstman met zijn rendieren door het scherm. */
function santaFly() {
  if (!prefs.xmas || document.hidden || reduced()) return;
  const el = document.createElement('div');
  el.className = 'santa-fly';
  el.setAttribute('aria-hidden', 'true');
  el.style.top = 10 + Math.random() * 14 + '%';
  el.innerHTML = '<span class="sf-deer">🦌</span><span class="sf-deer">🦌</span><span class="sf-sled">🛷<i>🎅</i></span>';
  document.body.appendChild(el);
  el.addEventListener('animationend', () => el.remove());
}
function santaSchedule(first) {
  clearTimeout(xm.flyTimer);
  if (!prefs.xmas) return;
  xm.flyTimer = setTimeout(() => { santaFly(); santaSchedule(false); }, first ? 9000 : 50000 + Math.random() * 50000);
}

function xmasSync() {
  const on = !!prefs.xmas;
  document.documentElement.classList.toggle('xmas', on);
  if (on) { xmasDom(); snowStart(); santaSchedule(!xm.flyTimer); } else { snowStop(); clearTimeout(xm.flyTimer); xm.flyTimer = 0; }
}
addEventListener('resize', () => { if (xm.raf) snowResize(); });
document.addEventListener('visibilitychange', () => { if (document.hidden) snowStop(); else if (prefs.xmas) snowStart(); });

// ---------- start ----------
xmasSync();
const urlCode = new URLSearchParams(location.search).get('code');
if (urlCode) {
  inviteCode = urlCode.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10);
  pendingCode = inviteCode; // vóór het tekenen, voor de uitnodigingsbanner
}
// Een uitnodigingslink voor een andere kamer dan de bewaarde sessie? Dan wil je naar die nieuwe kamer:
// de oude kamer hervatten we niet, maar je kunt er via een knop naar terug.
if (session && inviteCode && session.code !== inviteCode) {
  oldSession = session;
  session = null;
}
if (session) {
  send({ t: 'resume' });
} else {
  render();
}
