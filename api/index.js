import express from 'express';
import cors from 'cors';
import pg from 'pg';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';

const { Pool } = pg;

// ============ БД ============
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL?.includes('neon') || process.env.DATABASE_URL?.includes('railway')
    ? { rejectUnauthorized: false }
    : false,
});

async function initDb() {
  const sql = `
    CREATE TABLE IF NOT EXISTS players (
      id BIGINT PRIMARY KEY,
      username TEXT,
      first_name TEXT,
      coins BIGINT DEFAULT 0,
      tickets INT DEFAULT 5,
      max_tickets INT DEFAULT 5,
      last_regen TIMESTAMPTZ DEFAULT NOW(),
      upgrades JSONB DEFAULT '{"luck":0,"multiplier":0,"capacity":0}'::jsonb,
      total_tickets INT DEFAULT 0,
      total_won BIGINT DEFAULT 0,
      best_win BIGINT DEFAULT 0,
      last_bonus_date DATE,
      bonus_streak INT DEFAULT 0,
      quests JSONB DEFAULT '{}'::jsonb,
      quests_day DATE,
      selected_ticket TEXT DEFAULT 'bronze',
      ref_code TEXT UNIQUE,
      invited_by BIGINT,
      invited_count INT DEFAULT 0,
      invited_earned BIGINT DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_players_coins ON players(coins DESC);
    CREATE INDEX IF NOT EXISTS idx_players_ref_code ON players(ref_code);
  `;
  await pool.query(sql);
  console.log('DB initialized');
}

async function query(text, params) {
  return pool.query(text, params);
}

// ============ AUTH ============
const BOT_TOKEN = process.env.BOT_TOKEN;
const JWT_SECRET = process.env.JWT_SECRET;

function verifyInitData(initData) {
  if (!initData) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return null;
  params.delete('hash');
  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const calculatedHash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  if (calculatedHash !== hash) return null;
  const authDate = parseInt(params.get('auth_date') || '0', 10);
  if (Date.now() / 1000 - authDate > 86400) return null;
  const userRaw = params.get('user');
  if (!userRaw) return null;
  try { return JSON.parse(userRaw); } catch { return null; }
}

function signJwt(payload) {
  return jwt.sign(payload, JWT_SECRET, { expiresIn: '30d' });
}
function verifyJwt(token) {
  try { return jwt.verify(token, JWT_SECRET); } catch { return null; }
}
function authMiddleware(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'no_token' });
  const payload = verifyJwt(token);
  if (!payload) return res.status(401).json({ error: 'invalid_token' });
  req.userId = payload.userId;
  next();
}

// ============ КОНСТАНТЫ ============
const TICKET_REGEN_MS = 30 * 1000;
const MAX_UPGRADE_LEVEL = 10;

const TICKET_TYPES = {
  bronze: {
    name: 'Бронза', emoji: '🥉', cost: 0, multiplier: 1,
    prizes: [
      { weight: 35, amount: 0,   label: 'Пусто',  emoji: '😢' },
      { weight: 30, amount: 10,  label: '10',     emoji: '🪙' },
      { weight: 20, amount: 50,  label: '50',     emoji: '🪙' },
      { weight: 10, amount: 100, label: '100',    emoji: '🪙' },
      { weight: 4,  amount: 500, label: '500',    emoji: '💰' },
      { weight: 1,  amount: 2000,label: 'ДЖЕКПОТ',emoji: '🏆' },
    ],
  },
  silver: {
    name: 'Серебро', emoji: '🥈', cost: 50, multiplier: 2,
    prizes: [
      { weight: 30, amount: 0,    label: 'Пусто',  emoji: '😢' },
      { weight: 30, amount: 50,   label: '50',     emoji: '🪙' },
      { weight: 20, amount: 100,  label: '100',    emoji: '🪙' },
      { weight: 12, amount: 300,  label: '300',    emoji: '🪙' },
      { weight: 6,  amount: 1000, label: '1000',   emoji: '💰' },
      { weight: 2,  amount: 5000, label: 'ДЖЕКПОТ',emoji: '🏆' },
    ],
  },
  gold: {
    name: 'Золото', emoji: '🥇', cost: 200, multiplier: 4,
    prizes: [
      { weight: 25, amount: 0,     label: 'Пусто',  emoji: '😢' },
      { weight: 30, amount: 100,   label: '100',    emoji: '🪙' },
      { weight: 22, amount: 300,   label: '300',    emoji: '🪙' },
      { weight: 14, amount: 1000,  label: '1000',   emoji: '🪙' },
      { weight: 7,  amount: 5000,  label: '5000',   emoji: '💰' },
      { weight: 2,  amount: 20000, label: 'ДЖЕКПОТ',emoji: '🏆' },
    ],
  },
};

const UPGRADE_BASE = { luck: 100, multiplier: 200, capacity: 300 };
const QUEST_DEFS = [
  { id: 'tickets', title: 'Сотри 5 билетов', target: 5, reward: 100, rewardType: 'coins' },
  { id: 'win', title: 'Выиграй 3 раза', target: 3, reward: 2, rewardType: 'tickets' },
  { id: 'coins', title: 'Выиграй 500 монет', target: 500, reward: 200, rewardType: 'coins' },
];

// ============ ХЕЛПЕРЫ ============
function generateRefCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return code;
}
function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}
function yesterdayStr() {
  const d = new Date();
  d.setDate(d.getDate() - 1);
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}
function getMaxTickets(player) { return 5 + (player.upgrades?.capacity || 0) * 2; }
function regenTickets(player) {
  const now = Date.now();
  const lastRegen = new Date(player.last_regen).getTime();
  const elapsed = now - lastRegen;
  const max = getMaxTickets(player);
  if (player.tickets >= max) { player.last_regen = new Date(now).toISOString(); return false; }
  const gained = Math.floor(elapsed / TICKET_REGEN_MS);
  if (gained > 0) {
    player.tickets = Math.min(max, player.tickets + gained);
    player.last_regen = new Date(lastRegen + gained * TICKET_REGEN_MS).toISOString();
    return true;
  }
  return false;
}
function rollPrize(ticketType, luckLevel) {
  const cfg = TICKET_TYPES[ticketType];
  const luckFactor = (luckLevel || 0) * 0.05;
  const prizes = cfg.prizes.map(p => ({ ...p }));
  prizes[0].weight = Math.max(5, prizes[0].weight * (1 - luckFactor));
  const total = prizes.reduce((s, p) => s + p.weight, 0);
  let r = Math.random() * total;
  for (const p of prizes) { r -= p.weight; if (r <= 0) return p; }
  return prizes[0];
}
function applyMultiplier(amount, ticketType, upgradeMult) {
  const ticketMult = TICKET_TYPES[ticketType].multiplier;
  const upMult = 1 + (upgradeMult || 0) * 0.2;
  return Math.round(amount * ticketMult * upMult);
}
function ensureQuestsToday(player) {
  const today = todayStr();
  if (player.quests_day !== today) {
    player.quests_day = today;
    player.quests = {};
    for (const q of QUEST_DEFS) player.quests[q.id] = { progress: 0, claimed: false };
    return true;
  }
  return false;
}
function updateQuest(player, id, delta) {
  ensureQuestsToday(player);
  const q = player.quests[id];
  if (!q || q.claimed) return;
  const def = QUEST_DEFS.find(d => d.id === id);
  q.progress = Math.min(def.target, q.progress + delta);
}
function normalizePlayer(p) {
  return {
    id: Number(p.id),
    username: p.username,
    firstName: p.first_name,
    coins: Number(p.coins),
    tickets: p.tickets,
    maxTickets: p.max_tickets,
    lastRegen: new Date(p.last_regen).getTime(),
    upgrades: p.upgrades,
    totalTickets: p.total_tickets,
    totalWon: Number(p.total_won),
    bestWin: Number(p.best_win),
    lastBonusDate: p.last_bonus_date,
    bonusStreak: p.bonus_streak,
    quests: p.quests,
    questsDay: p.quests_day,
    selectedTicket: p.selected_ticket,
    refCode: p.ref_code,
    invitedCount: p.invited_count,
    invitedEarned: Number(p.invited_earned),
  };
}
async function getPlayer(userId) {
  const { rows } = await query('SELECT * FROM players WHERE id = $1', [userId]);
  return rows[0];
}
async function savePlayer(player) {
  await query(
    `UPDATE players SET
      coins = $1, tickets = $2, last_regen = $3, upgrades = $4,
      total_tickets = $5, total_won = $6, best_win = $7,
      last_bonus_date = $8, bonus_streak = $9,
      quests = $10, quests_day = $11, selected_ticket = $12,
      updated_at = NOW()
     WHERE id = $13`,
    [
      player.coins, player.tickets, player.last_regen, JSON.stringify(player.upgrades),
      player.total_tickets, player.total_won, player.best_win,
      player.last_bonus_date, player.bonus_streak,
      JSON.stringify(player.quests), player.quests_day, player.selected_ticket,
      player.id,
    ]
  );
}

// ============ EXPRESS ============
const app = express();
app.use(cors({
  origin: '*',
  credentials: false,
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
}));
app.use(express.json());

app.get('/', (req, res) => res.json({ ok: true }));
app.get('/health', (req, res) => res.json({ ok: true }));

// POST /api/player/auth
app.post('/api/player/auth', async (req, res) => {
  try {
    const { initData } = req.body || {};
    const tgUser = verifyInitData(initData);
    if (!tgUser) return res.status(401).json({ error: 'invalid_init_data' });

    const userId = tgUser.id;
    let player = await getPlayer(userId);

    if (!player) {
      let refCode;
      for (let attempt = 0; attempt < 5; attempt++) {
        refCode = generateRefCode();
        const exists = await query('SELECT 1 FROM players WHERE ref_code = $1', [refCode]);
        if (exists.rowCount === 0) break;
      }
      const insert = await query(
        `INSERT INTO players (id, username, first_name, ref_code)
         VALUES ($1, $2, $3, $4) RETURNING *`,
        [userId, tgUser.username || null, tgUser.first_name || null, refCode]
      );
      player = insert.rows[0];

      const startParam = new URLSearchParams(initData).get('start_param');
      if (startParam && startParam.startsWith('ref_')) {
        const inviterCode = startParam.slice(4);
        const inviter = await query(
          'SELECT id FROM players WHERE ref_code = $1 AND id != $2',
          [inviterCode, userId]
        );
        if (inviter.rowCount > 0) {
          const inviterId = inviter.rows[0].id;
          await query('UPDATE players SET invited_by = $1 WHERE id = $2', [inviterId, userId]);
          await query(
            `UPDATE players
             SET invited_count = invited_count + 1,
                 invited_earned = invited_earned + 200,
                 coins = coins + 200,
                 tickets = LEAST(max_tickets, tickets + 3)
             WHERE id = $1`,
            [inviterId]
          );
        }
      }
    }

    const token = signJwt({ userId });
    res.json({ token, player: normalizePlayer(player) });
  } catch (e) {
    console.error('auth error:', e);
    res.status(500).json({ error: 'server_error' });
  }
});

// GET /api/player/me
app.get('/api/player/me', authMiddleware, async (req, res) => {
  try {
    const player = await getPlayer(req.userId);
    if (!player) return res.status(404).json({ error: 'not_found' });
    regenTickets(player);
    await savePlayer(player);
    res.json({ player: normalizePlayer(player) });
  } catch (e) { console.error(e); res.status(500).json({ error: 'server_error' }); }
});

// POST /api/player/ticket
app.post('/api/player/ticket', authMiddleware, async (req, res) => {
  try {
    const { ticketType = 'bronze' } = req.body || {};
    if (!TICKET_TYPES[ticketType]) return res.status(400).json({ error: 'bad_ticket_type' });
    const player = await getPlayer(req.userId);
    if (!player) return res.status(404).json({ error: 'not_found' });
    regenTickets(player);
    const cfg = TICKET_TYPES[ticketType];
    if (ticketType === 'bronze') {
      if (player.tickets <= 0) { await savePlayer(player); return res.status(400).json({ error: 'no_tickets' }); }
      player.tickets -= 1;
    } else {
      if (Number(player.coins) < cfg.cost) { await savePlayer(player); return res.status(400).json({ error: 'not_enough_coins' }); }
      player.coins = Number(player.coins) - cfg.cost;
    }
    const prize = rollPrize(ticketType, player.upgrades?.luck || 0);
    let finalAmount = 0;
    player.total_tickets = (player.total_tickets || 0) + 1;
    if (prize.amount > 0) {
      finalAmount = applyMultiplier(prize.amount, ticketType, player.upgrades?.multiplier || 0);
      player.coins = Number(player.coins) + finalAmount;
      player.total_won = Number(player.total_won) + finalAmount;
      player.best_win = Math.max(Number(player.best_win), finalAmount);
      updateQuest(player, 'tickets', 1);
      updateQuest(player, 'win', 1);
      updateQuest(player, 'coins', finalAmount);
    } else {
      updateQuest(player, 'tickets', 1);
    }
    await savePlayer(player);
    res.json({
      prize: { amount: prize.amount, finalAmount, label: prize.label, emoji: prize.emoji, empty: prize.amount === 0 },
      player: normalizePlayer(player),
    });
  } catch (e) { console.error(e); res.status(500).json({ error: 'server_error' }); }
});

// POST /api/player/select-ticket
app.post('/api/player/select-ticket', authMiddleware, async (req, res) => {
  try {
    const { ticketType } = req.body || {};
    if (!TICKET_TYPES[ticketType]) return res.status(400).json({ error: 'bad_ticket_type' });
    const player = await getPlayer(req.userId);
    if (!player) return res.status(404).json({ error: 'not_found' });
    player.selected_ticket = ticketType;
    await savePlayer(player);
    res.json({ player: normalizePlayer(player) });
  } catch (e) { console.error(e); res.status(500).json({ error: 'server_error' }); }
});

// POST /api/player/upgrade
app.post('/api/player/upgrade', authMiddleware, async (req, res) => {
  try {
    const { kind } = req.body || {};
    if (!UPGRADE_BASE[kind]) return res.status(400).json({ error: 'bad_upgrade' });
    const player = await getPlayer(req.userId);
    if (!player) return res.status(404).json({ error: 'not_found' });
    const lvl = player.upgrades?.[kind] || 0;
    if (lvl >= MAX_UPGRADE_LEVEL) return res.status(400).json({ error: 'max_level' });
    const cost = Math.floor(UPGRADE_BASE[kind] * Math.pow(2, lvl));
    if (Number(player.coins) < cost) return res.status(400).json({ error: 'not_enough_coins' });
    player.coins = Number(player.coins) - cost;
    player.upgrades = { ...player.upgrades, [kind]: lvl + 1 };
    if (kind === 'capacity') {
      const max = getMaxTickets(player);
      player.tickets = Math.min(max, player.tickets + 2);
      player.max_tickets = max;
    }
    await savePlayer(player);
    res.json({ player: normalizePlayer(player) });
  } catch (e) { console.error(e); res.status(500).json({ error: 'server_error' }); }
});

// POST /api/player/bonus
app.post('/api/player/bonus', authMiddleware, async (req, res) => {
  try {
    const player = await getPlayer(req.userId);
    if (!player) return res.status(404).json({ error: 'not_found' });
    const today = todayStr();
    if (player.last_bonus_date === today) return res.status(400).json({ error: 'already_claimed' });
    let newStreak = 1;
    if (player.last_bonus_date === yesterdayStr()) newStreak = (player.bonus_streak || 0) + 1;
    const reward = Math.min(50 + (newStreak - 1) * 50, 500);
    player.bonus_streak = newStreak;
    player.last_bonus_date = today;
    player.coins = Number(player.coins) + reward;
    await savePlayer(player);
    res.json({ reward, player: normalizePlayer(player) });
  } catch (e) { console.error(e); res.status(500).json({ error: 'server_error' }); }
});

// POST /api/player/quest/claim
app.post('/api/player/quest/claim', authMiddleware, async (req, res) => {
  try {
    const { id } = req.body || {};
    const def = QUEST_DEFS.find(q => q.id === id);
    if (!def) return res.status(400).json({ error: 'bad_quest' });
    const player = await getPlayer(req.userId);
    if (!player) return res.status(404).json({ error: 'not_found' });
    ensureQuestsToday(player);
    const q = player.quests[id];
    if (!q || q.claimed) return res.status(400).json({ error: 'already_claimed' });
    if (q.progress < def.target) return res.status(400).json({ error: 'not_done' });
    q.claimed = true;
    if (def.rewardType === 'coins') player.coins = Number(player.coins) + def.reward;
    else player.tickets = Math.min(getMaxTickets(player), player.tickets + def.reward);
    await savePlayer(player);
    res.json({ player: normalizePlayer(player) });
  } catch (e) { console.error(e); res.status(500).json({ error: 'server_error' }); }
});

// GET /api/player/leaderboard
app.get('/api/player/leaderboard', async (req, res) => {
  try {
    const { rows } = await query(
      `SELECT id, first_name, username, coins, best_win FROM players ORDER BY coins DESC LIMIT 10`
    );
    res.json({
      players: rows.map(r => ({
        id: Number(r.id),
        name: r.first_name || r.username || 'Игрок',
        coins: Number(r.coins),
        best: Number(r.best_win),
      })),
    });
  } catch (e) { console.error(e); res.status(500).json({ error: 'server_error' }); }
});

// ============ VERCEL HANDLER ============
export default async function handler(req, res) {
  if (!global.__dbInitialized) {
    try {
      await initDb();
      global.__dbInitialized = true;
    } catch (e) {
      console.error('DB init failed:', e);
    }
  }
  return app(req, res);
}
