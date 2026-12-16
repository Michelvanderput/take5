'use strict';
// Stateless kamerlogica: alle state is JSON, tijd-gestuurde acties lopen via `tick`.
const crypto = require('crypto');
const { Game, sumPoints } = require('./game');
const bot = require('./bot');

const T = {
  STEP: +process.env.STEP_MS || 1000, // pauze tussen kaarten (animatie)
  TURN: 60000, // bedenktijd per beurt
  ROW: 30000, // bedenktijd om een rij te kiezen
  BREAK: 9000, // pauze tussen rondes
};
const PRESENCE_MS = 12000;
const CHAT_GAP = 600; // ms tussen twee berichten van dezelfde speler
const CHAT_KEEP = 50; // bewaarde berichten per kamer
// Na het nemen van een rij heeft de animatie meer tijd nodig: hoe meer punten, hoe dramatischer.
const takeMs = (pts) => Math.round(T.STEP * (pts < 5 ? 1.9 : 2.0 + (Math.min(pts, 10) - 5) * 0.08));
const BOT_NAMES = ['Koe Klaas', 'Bella', 'Dolly', 'Muu-ke', 'Gerda', 'Stier Piet', 'Lotte', 'Daisy', 'Henk'];

const hydrate = (d) => Object.assign(Object.create(Game.prototype), d, { rng: Math.random });
const cleanName = (n) => String(n || '').replace(/[^\p{L}\p{N} _.-]/gu, '').trim().slice(0, 20) || 'Speler';
const AVATARS = 6; // plaatjes in public/avatars/1..6.webp
const cleanAvatar = (v) => (Number.isInteger(v) && v >= 1 && v <= AVATARS ? v : 0);
const connected = (s, m, ctx) => m.bot || (ctx.seen[m.id] && ctx.now - ctx.seen[m.id] < PRESENCE_MS);
const isAuto = (s, id, ctx) => {
  const m = s.members.find((x) => x.id === id);
  return !m || m.bot || !connected(s, m, ctx);
};
const levelOf = (s, id) => {
  const m = s.members.find((x) => x.id === id);
  return m && m.bot ? s.botLevel || 'normal' : 'normal'; // afwezige/te late mensen worden redelijk gespeeld
};
const pick = (s, g, id) => bot.chooseCard(g, id, levelOf(s, id));
const schedule = (s, now, ms, action) => {
  s.nextAt = now + ms;
  s.nextAction = action;
};

function newRoom(code, hostName, avatar) {
  const m = { id: crypto.randomUUID(), token: crypto.randomUUID(), name: cleanName(hostName), bot: false, avatar: cleanAvatar(avatar) };
  return {
    state: { code, version: 0, hostId: m.id, members: [m], chat: [], chatSeq: 0, botLevel: 'normal', phase: 'lobby', targetScore: 66, game: null, nextAt: null, nextAction: null },
    member: m,
  };
}

function settleChoosing(s, ctx) {
  const g = s.game;
  if (g.phase !== 'choosing') return;
  for (const p of g.players) {
    if (g.chosen[p.id] !== undefined) continue;
    if (p.hand.length === 1) g.chosen[p.id] = p.hand[0]; // laatste kaart: geen keuze, automatisch
    else if (isAuto(s, p.id, ctx)) g.chosen[p.id] = pick(s, g, p.id);
  }
  if (g.allChosen()) {
    g.reveal();
    schedule(s, ctx.now, T.STEP, 'step');
  }
}

function runAction(s, ctx) {
  const g = s.game;
  const now = ctx.now;
  switch (s.nextAction) {
    case 'force':
      if (g.phase !== 'choosing') break;
      for (const p of g.players) if (g.chosen[p.id] === undefined) g.chosen[p.id] = pick(s, g, p.id);
      g.reveal();
      schedule(s, now, T.STEP, 'step');
      return;
    case 'autoRow':
      if (g.phase === 'chooseRow') {
        const tev = g.chooseRow(g.waitingFor, bot.chooseRow(g, g.waitingFor, levelOf(s, g.waitingFor)));
        schedule(s, now, takeMs(tev.points), 'step');
        return;
      }
      break;
    case 'nextRound':
      g.startRound();
      schedule(s, now, T.TURN, 'force');
      return;
    case 'step': {
      if (g.phase !== 'resolving') break;
      const ev = g.step();
      if (ev.type === 'needRow') schedule(s, now, isAuto(s, ev.playerId, ctx) ? T.STEP : T.ROW, 'autoRow');
      else if (ev.type === 'turnEnd') schedule(s, now, T.TURN, 'force');
      else if (ev.type === 'roundEnd') schedule(s, now, T.BREAK, 'nextRound');
      else if (ev.type === 'gameOver') s.nextAt = s.nextAction = null;
      else if (ev.type === 'sixth') schedule(s, now, takeMs(ev.points), 'step');
      else schedule(s, now, T.STEP, 'step');
      return;
    }
  }
  s.nextAt = s.nextAction = null;
}

/** Laat tijd-gestuurde dingen gebeuren: bots/afwezigen spelen, deadlines verlopen. */
function tick(s, ctx) {
  const g = s.game;
  if (!g) return;
  settleChoosing(s, ctx);
  if (g.phase === 'chooseRow' && isAuto(s, g.waitingFor, ctx) && s.nextAt - ctx.now > T.STEP) {
    schedule(s, ctx.now, T.STEP, 'autoRow');
  }
  if (s.nextAt && ctx.now >= s.nextAt) {
    runAction(s, ctx);
    settleChoosing(s, ctx);
  }
}

function view(s, forId, ctx) {
  const g = s.game;
  const players = s.members.map((m) => {
    const gp = g && g.player(m.id);
    return {
      id: m.id, name: m.name, bot: m.bot, avatar: m.avatar || 0, connected: !!connected(s, m, ctx), ready: !!(m.bot || m.ready),
      score: gp ? gp.score : 0,
      roundPoints: gp ? sumPoints(gp.pile) : 0,
      handCount: gp ? gp.hand.length : 0,
      hasChosen: g ? g.chosen[m.id] !== undefined || g.phase !== 'choosing' : false,
      stats: gp && g.phase === 'gameOver' ? gp.stats || { takes: 0, biggest: 0, sixths: 0, clean: 0 } : undefined,
    };
  });
  const v = {
    v: s.version, code: s.code, you: forId, hostId: s.hostId, phase: s.phase,
    targetScore: s.targetScore, botLevel: s.botLevel || 'normal', players, deadline: s.nextAt, now: ctx.now, chat: s.chat || [],
  };
  if (g) {
    const mine = g.player(forId);
    Object.assign(v, {
      gamePhase: g.phase, round: g.round, rows: g.rows,
      hand: mine ? mine.hand : [], myChoice: g.chosen[forId] ?? null,
      turnCards: g.phase === 'choosing' ? [] : g.turnCards,
      cursor: g.cursor, waitingFor: g.waitingFor, lastEvent: g.lastEvent, winners: g.winners,
    });
  }
  return v;
}

/** Voer een client-bericht uit op de state. Gooit Error bij ongeldige actie. */
function apply(s, me, body, ctx) {
  const host = () => {
    if (s.hostId !== me.id) throw new Error('Alleen de host kan dit');
  };
  const g = s.game;
  switch (body.t) {
    case 'poll':
    case 'resume':
      return;
    case 'chat': {
      const text = String(body.text ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
      if (!text) return;
      if (me.lastChat && ctx.now - me.lastChat < CHAT_GAP) throw new Error('Rustig aan, niet zo snel');
      me.lastChat = ctx.now;
      s.chat = s.chat || [];
      s.chat.push({ n: (s.chatSeq = (s.chatSeq || 0) + 1), id: me.id, name: me.name, text, at: ctx.now });
      if (s.chat.length > CHAT_KEEP) s.chat = s.chat.slice(-CHAT_KEEP);
      return;
    }
    case 'avatar':
      me.avatar = cleanAvatar(body.v);
      return;
    case 'addBot': {
      host();
      if (s.phase !== 'lobby') throw new Error('Spel is al gestart');
      if (s.members.length >= 10) throw new Error('Kamer is vol');
      const used = new Set(s.members.map((x) => x.name));
      const name = BOT_NAMES.find((n) => !used.has(n)) || 'Bot' + s.members.length;
      s.members.push({ id: crypto.randomUUID(), token: null, name, bot: true });
      return;
    }
    case 'kick': {
      host();
      if (s.phase !== 'lobby') throw new Error('Spel is al gestart');
      if (body.id !== me.id) s.members = s.members.filter((x) => x.id !== body.id);
      return;
    }
    case 'target':
      host();
      if (s.phase !== 'lobby') throw new Error('Spel is al gestart');
      s.targetScore = [30, 45, 66, 100].includes(body.v) ? body.v : 66;
      return;
    case 'ready':
      if (s.phase !== 'lobby') throw new Error('Spel is al gestart');
      me.ready = body.v === undefined ? !me.ready : !!body.v;
      return;
    case 'botlevel':
      host();
      if (s.phase !== 'lobby') throw new Error('Spel is al gestart');
      if (!bot.LEVELS.includes(body.v)) throw new Error('Onbekend niveau');
      s.botLevel = body.v;
      return;
    case 'start': {
      host();
      if (s.phase !== 'lobby') throw new Error('Al gestart');
      if (s.members.length < 2) throw new Error('Minimaal 2 spelers (voeg desnoods een bot toe)');
      const wacht = s.members.filter((m) => !m.bot && !m.ready).map((m) => m.name);
      if (wacht.length) throw new Error(`Wachten op ${wacht.join(', ')}`);
      s.phase = 'game';
      s.game = new Game(s.members.map((m) => ({ id: m.id })), { targetScore: s.targetScore });
      s.game.startRound();
      schedule(s, ctx.now, T.TURN, 'force');
      return;
    }
    case 'play':
      if (!g) throw new Error('Spel is niet gestart');
      g.submit(me.id, body.card);
      return;
    case 'pickRow':
      if (!g) throw new Error('Spel is niet gestart');
      schedule(s, ctx.now, takeMs(g.chooseRow(me.id, body.row).points), 'step');
      return;
    case 'stop':
      host();
      if (s.phase !== 'game') throw new Error('Er loopt geen spel');
      s.game = null;
      s.phase = 'lobby';
      s.nextAt = s.nextAction = null;
      s.members.forEach((m) => { m.ready = false; });
      return;
    case 'rematch':
      host();
      if (!g || g.phase !== 'gameOver') throw new Error('Spel is nog bezig');
      s.game = null;
      s.phase = 'lobby';
      s.nextAt = s.nextAction = null;
      s.members = s.members.filter((m) => !m.left); // wie halverwege wegging, doet niet mee
      // wie nog meekijkt staat meteen op ready: de host hoeft alleen nog op Start te drukken
      s.members.forEach((m) => { m.ready = !m.bot && !!connected(s, m, ctx); });
      return;
    case 'leave': {
      if (s.phase === 'lobby') s.members = s.members.filter((x) => x !== me);
      else { me.bot = true; me.left = true; } // een bot neemt het over
      if (s.hostId === me.id) {
        const next = s.members.find((x) => !x.bot);
        if (next) s.hostId = next.id;
      }
      return;
    }
    default:
      throw new Error('Onbekende actie');
  }
}

module.exports = { newRoom, apply, tick, view, hydrate, cleanName, cleanAvatar, T };
