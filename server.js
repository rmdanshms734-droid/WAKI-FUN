require('dotenv').config();

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const { Server } = require('socket.io');
const { AccessToken, RoomServiceClient } = require('livekit-server-sdk');

const LIVEKIT_URL = process.env.LIVEKIT_URL ? process.env.LIVEKIT_URL.trim() : '';
const LIVEKIT_API_KEY = process.env.LIVEKIT_API_KEY ? process.env.LIVEKIT_API_KEY.trim() : '';
const LIVEKIT_API_SECRET = process.env.LIVEKIT_API_SECRET ? process.env.LIVEKIT_API_SECRET.trim() : '';

const isLiveKitConfigured = Boolean(LIVEKIT_URL && LIVEKIT_API_KEY && LIVEKIT_API_SECRET);
const roomService = isLiveKitConfigured
  ? new RoomServiceClient(
      LIVEKIT_URL.replace(/^wss:/i, 'https:').replace(/^ws:/i, 'http:'),
      LIVEKIT_API_KEY,
      LIVEKIT_API_SECRET,
      { requestTimeout: 8 }
    )
  : null;

if (!isLiveKitConfigured) {
  console.warn('تحذير: إعدادات LiveKit غير مكتملة في ملف .env');
}

const PORT = Number(process.env.PORT) || 3000;
const MAX_SPEAKER_SEATS = 10;
const MAX_TOTAL_ROOMS = 50;

fs.mkdirSync(path.join(__dirname, 'data'), { recursive: true });
const db = new DatabaseSync(path.join(__dirname, 'data', 'waki.sqlite'));
db.exec(`
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS rooms (
 name TEXT PRIMARY KEY,
 owner_user_id INTEGER,
 type TEXT NOT NULL CHECK(type IN ("عامة","خاصة")),
 icon TEXT NOT NULL,
 created_by TEXT NOT NULL,
 password_hash TEXT,
 is_default INTEGER NOT NULL DEFAULT 0,
 created_at INTEGER NOT NULL,
 FOREIGN KEY(owner_user_id) REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_rooms_owner ON rooms(owner_user_id);
CREATE TABLE IF NOT EXISTS room_moderators (
 room_name TEXT NOT NULL,
 user_id INTEGER NOT NULL,
 appointed_by INTEGER NOT NULL,
 created_at INTEGER NOT NULL,
 PRIMARY KEY(room_name,user_id),
 FOREIGN KEY(room_name) REFERENCES rooms(name) ON DELETE CASCADE,
 FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE,
 FOREIGN KEY(appointed_by) REFERENCES users(id)
);
CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
  CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);
`);
db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now());
const userColumns = db.prepare('PRAGMA table_info(users)').all().map(column => column.name);
if (!userColumns.includes('level')) {
  db.exec('ALTER TABLE users ADD COLUMN level INTEGER NOT NULL DEFAULT 1');
}
if (!userColumns.includes('xp')) {
  db.exec('ALTER TABLE users ADD COLUMN xp INTEGER NOT NULL DEFAULT 0');
}

db.exec("CREATE TABLE IF NOT EXISTS gift_transactions (id INTEGER PRIMARY KEY AUTOINCREMENT, sender_id INTEGER NOT NULL, recipient_id INTEGER NOT NULL, gift_id TEXT NOT NULL, gift_name TEXT NOT NULL, amount INTEGER NOT NULL CHECK(amount > 0), created_at INTEGER NOT NULL, FOREIGN KEY(sender_id) REFERENCES users(id) ON DELETE CASCADE, FOREIGN KEY(recipient_id) REFERENCES users(id) ON DELETE CASCADE); CREATE INDEX IF NOT EXISTS idx_gifts_sender ON gift_transactions(sender_id, created_at); CREATE INDEX IF NOT EXISTS idx_gifts_recipient ON gift_transactions(recipient_id, created_at);");


db.exec("CREATE TABLE IF NOT EXISTS wallet_transactions (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, type TEXT NOT NULL, amount INTEGER NOT NULL CHECK(amount > 0), balance_after INTEGER NOT NULL, description TEXT NOT NULL, reference TEXT, created_at INTEGER NOT NULL, FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE); CREATE INDEX IF NOT EXISTS idx_wallet_user_created ON wallet_transactions(user_id, created_at);");

db.exec("CREATE TABLE IF NOT EXISTS topup_requests (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, package_id TEXT NOT NULL, coins INTEGER NOT NULL CHECK(coins > 0), amount_piasters INTEGER NOT NULL CHECK(amount_piasters > 0), payment_reference TEXT NOT NULL UNIQUE, status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')), created_at INTEGER NOT NULL, reviewed_at INTEGER, reviewed_by INTEGER, admin_note TEXT, FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE, FOREIGN KEY(reviewed_by) REFERENCES users(id)); CREATE INDEX IF NOT EXISTS idx_topups_user_created ON topup_requests(user_id, created_at); CREATE INDEX IF NOT EXISTS idx_topups_status_created ON topup_requests(status, created_at);");

db.exec(`
  CREATE TABLE IF NOT EXISTS daily_login_rewards (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    reward_day TEXT NOT NULL,
    coins INTEGER NOT NULL DEFAULT 2000,
    created_at INTEGER NOT NULL,
    UNIQUE(user_id, reward_day),
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
  );
`);
const dailyRewardColumns = db.prepare("PRAGMA table_info(daily_login_rewards)").all().map(column => column.name);
if (!dailyRewardColumns.includes("streak_day")) {
  db.exec("ALTER TABLE daily_login_rewards ADD COLUMN streak_day INTEGER NOT NULL DEFAULT 1");
}


const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store'
};

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, JSON_HEADERS);
  res.end(JSON.stringify(payload));
}

function normalizeRoomName(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\r\n\t]/g, ' ').trim().slice(0, 50);
}

function normalizeDisplayName(value) {
  if (typeof value !== 'string') return 'مستخدم';
  const cleaned = value.replace(/[\r\n\t]/g, ' ').trim().slice(0, 24);
  return cleaned || 'مستخدم';
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 32).toString('hex');
  return salt + ':' + derived;
}

function verifyPassword(password, storedHash) {
  if (typeof password !== 'string' || !storedHash) return false;
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, expectedHex] = parts;
  const derived = crypto.scryptSync(password, salt, 32);
  const expected = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

async function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 10000) {
        reject(new Error('حجم الطلب كبير'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try { resolve(JSON.parse(body || '{}')); }
      catch (_) { reject(new Error('بيانات غير صحيحة')); }
    });
    req.on('error', reject);
  });
}

function createSession(userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const now = Date.now();
  const expiresAt = now + 30 * 24 * 60 * 60 * 1000;
  db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
    .run(tokenHash, userId, expiresAt, now);
  return { token, expiresAt };
}

function getUserFromToken(token) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 200) return null;
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const row = db.prepare(`
    SELECT users.id, users.username, users.display_name
    FROM sessions JOIN users ON users.id = sessions.user_id
    WHERE sessions.token_hash = ? AND sessions.expires_at > ?
  `).get(tokenHash, Date.now());
  return row || null;
}

function getBearerToken(req) {
  const header = req.headers.authorization || '';
  return header.startsWith('Bearer ') ? header.slice(7) : '';
}

function isWakiAdmin(user) {
  const adminUsername = (process.env.ADMIN_USERNAME || '').trim().toLowerCase();
  return Boolean(user && adminUsername && user.username.toLowerCase() === adminUsername);
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'POST' &&
      (req.url === '/api/register' || req.url === '/api/login')) {
    try {
      const body = await readJsonBody(req);
      const username = typeof body.username === 'string'
        ? body.username.trim().toLowerCase() : '';
      const password = typeof body.password === 'string' ? body.password : '';
      const displayName = normalizeDisplayName(body.displayName || username);

      if (!/^[\p{L}\p{N}_]{3,24}$/u.test(username)) {
        return sendJson(res, 400, { error: 'اسم المستخدم يجب أن يكون من 3 إلى 24 حرفًا أو رقمًا أو _' });
      }
      if (password.length < 8 || password.length > 128) {
        return sendJson(res, 400, { error: 'كلمة المرور يجب أن تكون 8 أحرف على الأقل' });
      }

      if (req.url === '/api/register') {
        try {
          const result = db.prepare(
            'INSERT INTO users (username, display_name, password_hash, created_at) VALUES (?, ?, ?, ?)'
          ).run(username, displayName, hashPassword(password), Date.now());
          const userId = Number(result.lastInsertRowid);
          const session = createSession(userId);
          return sendJson(res, 201, {
            token: session.token,
            expiresAt: session.expiresAt,
            user: { id: userId, username, displayName, isAdmin: isWakiAdmin({ username }) }
          });
        } catch (error) {
          if (String(error.message).includes('UNIQUE')) {
            return sendJson(res, 409, { error: 'اسم المستخدم مستخدم بالفعل' });
          }
          throw error;
        }
      }

      const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
      if (!user || !verifyPassword(password, user.password_hash)) {
        return sendJson(res, 401, { error: 'اسم المستخدم أو كلمة المرور غير صحيحة' });
      }
      const dailyReward = grantDailyLoginReward(user.id);
const session = createSession(user.id);
      return sendJson(res, 200, {
        token: session.token,
        expiresAt: session.expiresAt,
          dailyReward,
        user: { id: user.id, username: user.username, displayName: user.display_name, isAdmin: isWakiAdmin(user) }
      });
    } catch (error) {
      console.error('خطأ في الحسابات:', error.message);
      return sendJson(res, 400, { error: 'تعذر معالجة الطلب، راجع البيانات وحاول مرة أخرى' });
    }
  }

  if (req.method === 'POST' && req.url === '/api/profile') {
    const user = getUserFromToken(getBearerToken(req));
    if (!user) return sendJson(res, 401, { error: 'تسجيل الدخول مطلوب' });

    const body = await readJsonBody(req);
    const displayName = String(body.displayName || '').trim();
    const bio = String(body.bio || '').trim();
    const avatarUrl = String(body.avatarUrl || '').trim();

    if (displayName.length < 2 || displayName.length > 24)
      return sendJson(res, 400, { error: 'الاسم الظاهر يجب أن يكون من 2 إلى 24 حرفًا' });
    if (bio.length > 160)
      return sendJson(res, 400, { error: 'النبذة لا تتجاوز 160 حرفًا' });
    if (avatarUrl && (!(avatarUrl.startsWith('https://') || avatarUrl.startsWith('http://')) || avatarUrl.length > 2000))
      return sendJson(res, 400, { error: 'رابط الصورة غير صالح' });

    db.prepare('UPDATE users SET display_name = ?, bio = ?, avatar_url = ? WHERE id = ?')
      .run(displayName, bio, avatarUrl || null, user.id);

    const account = db.prepare('SELECT id, username, display_name, avatar_url, bio, coins, level, xp FROM users WHERE id = ?').get(user.id);
    return sendJson(res, 200, {
      ok: true,
      user: {
        id: account.id,
        username: account.username,
        displayName: account.display_name,
        avatarUrl: account.avatar_url,
        bio: account.bio,
        coins: account.coins,
        level: account.level,
        xp: account.xp,
        isAdmin: isWakiAdmin(user)
      }
    });
  }

  if (req.method === 'GET' && req.url === '/api/me') {
    const user = getUserFromToken(getBearerToken(req));
    if (!user) return sendJson(res, 401, { error: 'تسجيل الدخول مطلوب' });

    const account = db.prepare('SELECT id, username, display_name, avatar_url, bio, coins, level, xp FROM users WHERE id = ?').get(user.id);
    return sendJson(res, 200, {
      user: {
        id: account.id,
        username: account.username,
        displayName: account.display_name,
        avatarUrl: account.avatar_url,
        bio: account.bio,
        coins: account.coins,
        level: account.level,
        xp: account.xp,
        isAdmin: isWakiAdmin(user)
      }
    });
  }

  if (req.method === 'POST' && req.url === '/api/gifts/send') {
    const user = getUserFromToken(getBearerToken(req));
    if (!user) return sendJson(res, 401, { error: 'سجّل الدخول أولاً' });

    const body = await readJsonBody(req);
    const recipientUsername = typeof body.recipientUsername === 'string'
      ? body.recipientUsername.trim().toLowerCase()
      : '';
    const giftId = typeof body.giftId === 'string' ? body.giftId : '';

    const gifts = {
      rose: { name: 'وردة', amount: 10 },
      heart: { name: 'قلب', amount: 25 },
      star: { name: 'نجمة', amount: 50 },
      crown: { name: 'تاج', amount: 100 },
      diamond: { name: 'ماسة', amount: 250 }
    };

    const gift = gifts[giftId];
    if (!gift) return sendJson(res, 400, { error: 'الهدية غير متاحة' });
    if (recipientUsername.length < 3 || recipientUsername.length > 24) {
      return sendJson(res, 400, { error: 'اكتب اسم حساب صحيحاً' });
    }

    const recipient = db.prepare(
      'SELECT id, username, display_name FROM users WHERE lower(username) = ?'
    ).get(recipientUsername);

    if (!recipient) return sendJson(res, 404, { error: 'هذا الحساب غير موجود' });
    if (recipient.id === user.id) {
      return sendJson(res, 400, { error: 'لا يمكنك إرسال هدية لنفسك' });
    }

    let transactionStarted = false;
    try {
      db.exec('BEGIN IMMEDIATE');
      transactionStarted = true;

      const debit = db.prepare(
        'UPDATE users SET coins = coins - ? WHERE id = ? AND coins >= ?'
      ).run(gift.amount, user.id, gift.amount);

      if (Number(debit.changes) !== 1) {
        db.exec('ROLLBACK');
        transactionStarted = false;
        return sendJson(res, 400, { error: 'رصيدك من العملات لا يكفي لهذه الهدية' });
      }

      db.prepare('UPDATE users SET coins = coins + ? WHERE id = ?')
        .run(gift.amount, recipient.id);

      db.prepare(
        'INSERT INTO gift_transactions (sender_id, recipient_id, gift_id, gift_name, amount, created_at) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(user.id, recipient.id, giftId, gift.name, gift.amount, Date.now());

      const balance = db.prepare('SELECT coins FROM users WHERE id = ?').get(user.id).coins;
      const recipientBalance = db.prepare('SELECT coins FROM users WHERE id = ?').get(recipient.id).coins;
      const walletEntry = db.prepare('INSERT INTO wallet_transactions (user_id, type, amount, balance_after, description, reference, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
      const walletTime = Date.now();
      walletEntry.run(user.id, 'gift_sent', gift.amount, balance, 'إرسال هدية: ' + gift.name, 'gift:' + giftId, walletTime);
      walletEntry.run(recipient.id, 'gift_received', gift.amount, recipientBalance, 'استلام هدية: ' + gift.name, 'gift:' + giftId, walletTime);

      db.exec('COMMIT');
      transactionStarted = false;

      return sendJson(res, 200, {
        message: 'تم إرسال الهدية بنجاح',
        gift: { id: giftId, name: gift.name, amount: gift.amount },
        recipient: recipient.display_name,
        coins: balance
      });
    } catch (error) {
      if (transactionStarted) {
        try { db.exec('ROLLBACK'); } catch (_) {}
      }
      console.error('Gift transaction error:', error.message);
      return sendJson(res, 500, { error: 'تعذر إرسال الهدية حالياً' });
    }
  }

  if (req.method === 'GET' && req.url === '/api/gifts/history') {
    const user = getUserFromToken(getBearerToken(req));
    if (!user) return sendJson(res, 401, { error: 'سجّل الدخول أولاً' });

    const history = db.prepare(
      'SELECT g.id, g.gift_name, g.amount, g.created_at, s.username AS sender_username, s.display_name AS sender_name, r.username AS recipient_username, r.display_name AS recipient_name FROM gift_transactions g JOIN users s ON s.id = g.sender_id JOIN users r ON r.id = g.recipient_id WHERE g.sender_id = ? OR g.recipient_id = ? ORDER BY g.created_at DESC LIMIT 50'
    ).all(user.id, user.id);

    return sendJson(res, 200, { history });
  }

  if (req.method === 'GET' && req.url === '/api/wallet/history') {
    const user = getUserFromToken(getBearerToken(req));
    if (!user) return sendJson(res, 401, { error: 'سجّل الدخول أولاً' });
    const history = db.prepare(
      'SELECT id, type, amount, balance_after, description, reference, created_at FROM wallet_transactions WHERE user_id = ? ORDER BY created_at DESC LIMIT 100'
    ).all(user.id);
    return sendJson(res, 200, { history });
  }


  const topupPackages = {
    bronze: { name: 'البرونزية', coins: 1000, price: 10 },
    silver: { name: 'الفضية', coins: 7000, price: 50 },
    gold: { name: 'الذهبية', coins: 18000, price: 100 },
    diamond: { name: 'الماسية', coins: 45000, price: 200 },
    royal: { name: 'الملكية', coins: 120000, price: 500 },
    legendary: { name: 'الأسطورية', coins: 300000, price: 1000 }
  };

  if (req.method === 'GET' && req.url === '/api/topups/config') {
    const user = getUserFromToken(getBearerToken(req));
    if (!user) return sendJson(res, 401, { error: 'سجّل الدخول أولاً' });
    return sendJson(res, 200, {
      paymentMethod: 'Vodafone Cash',
      paymentNumber: process.env.VODAFONE_CASH_NUMBER || '',
      packages: Object.entries(topupPackages).map(([id, item]) => ({ id, ...item }))
    });
  }

  if (req.method === 'POST' && req.url === '/api/topups/request') {
    const user = getUserFromToken(getBearerToken(req));
    if (!user) return sendJson(res, 401, { error: 'سجّل الدخول أولاً' });
    try {
      const body = await readJsonBody(req);
      const packageId = typeof body.packageId === 'string' ? body.packageId : '';
      const reference = typeof body.paymentReference === 'string' ? body.paymentReference.trim() : '';
      const pack = topupPackages[packageId];
      if (!pack) return sendJson(res, 400, { error: 'اختر باقة صحيحة' });
      if (reference.length < 4 || reference.length > 80 || !/^[\p{L}\p{N}._/-]+$/u.test(reference)) {
        return sendJson(res, 400, { error: 'اكتب الرقم المرجعي للتحويل بشكل صحيح' });
      }
      const now = Date.now();
      const result = db.prepare(
        'INSERT INTO topup_requests (user_id, package_id, coins, amount_piasters, payment_reference, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).run(user.id, packageId, pack.coins, pack.price * 100, reference, 'pending', now);
      return sendJson(res, 201, {
        message: 'تم تسجيل طلب الشحن، وسيظهر للمدير للمراجعة بعد التحقق من التحويل',
        requestId: Number(result.lastInsertRowid),
        status: 'pending'
      });
    } catch (error) {
      if (String(error.message).includes('UNIQUE')) {
        return sendJson(res, 409, { error: 'هذا الرقم المرجعي مسجل من قبل' });
      }
      console.error('Topup request error:', error.message);
      return sendJson(res, 400, { error: 'تعذر تسجيل الطلب، راجع البيانات وحاول مرة أخرى' });
    }
  }

  if (req.method === 'GET' && req.url === '/api/topups/mine') {
    const user = getUserFromToken(getBearerToken(req));
    if (!user) return sendJson(res, 401, { error: 'سجّل الدخول أولاً' });
    const requests = db.prepare(
      'SELECT id, package_id, coins, amount_piasters, payment_reference, status, created_at, reviewed_at, admin_note FROM topup_requests WHERE user_id = ? ORDER BY created_at DESC LIMIT 50'
    ).all(user.id);
    return sendJson(res, 200, { requests });
  }

  if (req.method === 'GET' && req.url === '/api/admin/topups') {
    const admin = getUserFromToken(getBearerToken(req));
    if (!admin) return sendJson(res, 401, { error: 'سجّل الدخول أولاً' });
    if (!isWakiAdmin(admin)) return sendJson(res, 403, { error: 'هذه الصفحة للمدير فقط' });
    const requests = db.prepare(
      'SELECT t.id, t.package_id, t.coins, t.amount_piasters, t.payment_reference, t.status, t.created_at, u.username, u.display_name FROM topup_requests t JOIN users u ON u.id = t.user_id ORDER BY CASE WHEN t.status = \'pending\' THEN 0 ELSE 1 END, t.created_at DESC LIMIT 200'
    ).all();
    return sendJson(res, 200, { requests });
  }

  if (req.method === 'POST' && req.url === '/api/admin/topups/review') {
    const admin = getUserFromToken(getBearerToken(req));
    if (!admin) return sendJson(res, 401, { error: 'سجّل الدخول أولاً' });
    if (!isWakiAdmin(admin)) return sendJson(res, 403, { error: 'هذه العملية للمدير فقط' });
    let transactionStarted = false;
    try {
      const body = await readJsonBody(req);
      const requestId = Number(body.requestId);
      const action = body.action;
      const note = typeof body.note === 'string' ? body.note.trim().slice(0, 200) : '';
      if (!Number.isSafeInteger(requestId) || requestId < 1 || !['approve', 'reject'].includes(action)) {
        return sendJson(res, 400, { error: 'بيانات المراجعة غير صحيحة' });
      }

      db.exec('BEGIN IMMEDIATE');
      transactionStarted = true;
      const request = db.prepare(
        "SELECT id, user_id, package_id, coins, amount_piasters, payment_reference, status FROM topup_requests WHERE id = ?"
      ).get(requestId);
      if (!request) {
        db.exec('ROLLBACK');
        transactionStarted = false;
        return sendJson(res, 404, { error: 'طلب الشحن غير موجود' });
      }
      if (request.status !== 'pending') {
        db.exec('ROLLBACK');
        transactionStarted = false;
        return sendJson(res, 409, { error: 'تمت مراجعة هذا الطلب من قبل' });
      }

      const reviewedAt = Date.now();
      if (action === 'approve') {
        db.prepare('UPDATE users SET coins = coins + ? WHERE id = ?').run(request.coins, request.user_id);
        const balance = db.prepare('SELECT coins FROM users WHERE id = ?').get(request.user_id).coins;
        db.prepare(
          'INSERT INTO wallet_transactions (user_id, type, amount, balance_after, description, reference, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
        ).run(
          request.user_id, 'deposit', request.coins, balance,
          'شحن محفظة عبر فودافون كاش - طلب #' + request.id,
          'topup:' + request.id, reviewedAt
        );
        db.prepare(
          "UPDATE topup_requests SET status = 'approved', reviewed_at = ?, reviewed_by = ?, admin_note = ? WHERE id = ? AND status = 'pending'"
        ).run(reviewedAt, admin.id, note, request.id);
      } else {
        db.prepare(
          "UPDATE topup_requests SET status = 'rejected', reviewed_at = ?, reviewed_by = ?, admin_note = ? WHERE id = ? AND status = 'pending'"
        ).run(reviewedAt, admin.id, note, request.id);
      }
      db.exec('COMMIT');
      transactionStarted = false;
      return sendJson(res, 200, {
        message: action === 'approve' ? 'تم اعتماد الطلب وإضافة العملات' : 'تم رفض الطلب',
        requestId
      });
    } catch (error) {
      if (transactionStarted) {
        try { db.exec('ROLLBACK'); } catch (_) {}
      }
      console.error('Topup review error:', error.message);
      return sendJson(res, 500, { error: 'تعذرت مراجعة الطلب حالياً' });
    }
  }

  if (req.method === 'POST' && req.url === '/api/logout') {
    const token = getBearerToken(req);
    if (token) {
      const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
      db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
    }
    return sendJson(res, 200, { message: 'تم تسجيل الخروج' });
  }
  if (req.method === 'GET' && req.url === '/') {
    fs.readFile(path.join(__dirname, 'index.html'), (err, data) => {
      if (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('خطأ في تشغيل التطبيق');
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(data);
    });
    return;
  }

  if (req.method === 'GET' && req.url === '/favicon.ico') {
    res.writeHead(204);
    return res.end();
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not Found');
});

const io = new Server(server);

// roomName -> { name, type: 'عامة'|'خاصة', icon, createdBy, creatorSocketId, passwordHash, isDefault, createdAt }
const roomsCatalog = new Map([["خدمة العملاء",{name:"خدمة العملاء",type:"عامة",icon:"🎧",createdBy:"النظام",creatorSocketId:null,ownerUserId:null,passwordHash:null,isDefault:true,createdAt:1}]]);

// تحميل الغرف المحفوظة من قاعدة البيانات
for (const row of db.prepare("SELECT name, owner_user_id, type, icon, created_by, password_hash, is_default, created_at FROM rooms").all()) {
  roomsCatalog.set(row.name, {
    name: row.name,
    ownerUserId: row.owner_user_id,
    type: row.type,
    icon: row.icon,
    createdBy: row.created_by,
    creatorSocketId: null,
    passwordHash: row.password_hash,
    isDefault: Boolean(row.is_default),
    createdAt: row.created_at
  });
}


// roomName -> { hostId: string|null, members: Map<socketId, {name, identity}>, speakers: Map<socketId, {seat, name}>, handRequests: Set<socketId> }

db.exec(`
  CREATE TABLE IF NOT EXISTS xp_rewards (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    reward_day TEXT NOT NULL,
    points INTEGER NOT NULL CHECK(points > 0),
    created_at INTEGER NOT NULL,
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_xp_rewards_user_day
  ON xp_rewards(user_id, reward_day);
`);

const roomStates = new Map();
const roomCleanupQueues = new Map();
const roomHostTransfers = new Set();
const roomMembershipCleanups = new Map();

function enqueueRoomCleanup(room, task) {
  const previous = roomCleanupQueues.get(room) || Promise.resolve();
  const current = previous.catch(() => {}).then(task);
  roomCleanupQueues.set(room, current);
  return current.finally(() => {
    if (roomCleanupQueues.get(room) === current) {
      roomCleanupQueues.delete(room);
      roomHostTransfers.delete(room);
    }
  });
}

function ensureRoomMeta(room) {
  let meta = roomsCatalog.get(room);
  if (!meta) {
    meta = {
      name: room,
      type: 'عامة',
      icon: '🎙️',
      createdBy: 'مستخدم',
      creatorSocketId: null,
      passwordHash: null,
      isDefault: false,
      createdAt: Date.now()
    };
    roomsCatalog.set(room, meta);
  }
  return meta;
}

function getOrCreateRoomState(room) {
  let state = roomStates.get(room);
  if (!state) {
    state = {
      hostId: null,
      members: new Map(),
      speakers: new Map(),
      handRequests: new Set()
    };
    roomStates.set(room, state);
  }
  return state;
}

function getRoomCounts() {
  const counts = {};
  for (const [room, state] of roomStates) {
    if (state.members.size > 0) {
      counts[room] = state.members.size;
    }
  }
  return counts;
}

function buildPublicRoomInfo(meta) {
  const state = roomStates.get(meta.name);
  return {
    name: meta.name,
    type: meta.type,
    icon: meta.icon,
    createdBy: meta.createdBy,
    isDefault: meta.isDefault,
    hasPassword: Boolean(meta.passwordHash),
    memberCount: state ? state.members.size : 0,
    createdAt: meta.createdAt
  };
}

function buildRoomList() {
  const list = [...roomsCatalog.values()].map(buildPublicRoomInfo);
  list.sort((a, b) => {
    if (a.isDefault !== b.isDefault) return a.isDefault ? 1 : -1;
    return b.createdAt - a.createdAt;
  });
  return list;
}

function broadcastRoomListAndCounts() {
  io.emit('roomCounts', getRoomCounts());
  io.emit('roomList', buildRoomList());
}

function findAvailableSeat(state) {
  const taken = new Set();
  for (const speaker of state.speakers.values()) {
    taken.add(speaker.seat);
  }
  for (let seat = 1; seat <= MAX_SPEAKER_SEATS; seat++) {
    if (!taken.has(seat)) return seat;
  }
  return null;
}

function emitRoomState(room) {
  const state = roomStates.get(room);
  if (!state) return;

  const hostMember = state.hostId ? state.members.get(state.hostId) : null;
  const seats = [];

  for (let seat = 1; seat <= MAX_SPEAKER_SEATS; seat++) {
    let occupant = null;
    for (const [userId, speaker] of state.speakers) {
      if (speaker.seat === seat) {
        const member = state.members.get(userId);
        occupant = {
          userId,
          name: member ? member.name : speaker.name,
          identity: member ? member.identity : null
        };
        break;
      }
    }
    seats.push({ seat, occupant });
  }

  io.to(room).emit('roomState', {
    room,
    memberCount: state.members.size,
    members: [...state.members.entries()].map(([socketId, member]) => {
      const account = member.accountId
        ? db.prepare('SELECT avatar_url, coins, level, xp FROM users WHERE id = ?').get(member.accountId)
        : null;
      return {
        userId: socketId,
        name: member.name,
        avatarUrl: account?.avatar_url || '',
        coins: Number(account?.coins || 0),
        level: Number(account?.level || 1),
        xp: Number(account?.xp || 0),
        identity: member.identity || null
      };
    }),
    host: hostMember
      ? {
          userId: state.hostId,
          name: hostMember.name,
          identity: hostMember.identity
        }
      : null,
    seats
  });
}

const XP_REWARD_POINTS = 10;
const XP_REWARD_INTERVAL_MS = 5 * 60 * 1000;
const XP_DAILY_LIMIT = 120;

function getXpRewardDay() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Cairo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return values.year + "-" + values.month + "-" + values.day;
}


function grantDailyLoginReward(userId) {
  const today = getXpRewardDay();
  let transactionStarted = false;

  try {
    db.exec("BEGIN IMMEDIATE");
    transactionStarted = true;

    const alreadyRewarded = db.prepare(
      "SELECT id FROM daily_login_rewards WHERE user_id = ? AND reward_day = ?"
    ).get(userId, today);

    if (alreadyRewarded) {
      db.exec("COMMIT");
      transactionStarted = false;
      return { rewarded: false, coins: 0 };
    }

    const previous = db.prepare(
      "SELECT reward_day, streak_day FROM daily_login_rewards WHERE user_id = ? ORDER BY reward_day DESC LIMIT 1"
    ).get(userId);

    const yesterdayDate = new Date(today + "T00:00:00Z");
    yesterdayDate.setUTCDate(yesterdayDate.getUTCDate() - 1);
    const yesterday = yesterdayDate.toISOString().slice(0, 10);

    const streakDay = previous && previous.reward_day === yesterday
      ? (Number(previous.streak_day) % 7) + 1
      : 1;

    const rewardCoins = 2000 + (streakDay - 1) * 500;
    const now = Date.now();

    const update = db.prepare(
      "UPDATE users SET coins = coins + ? WHERE id = ?"
    ).run(rewardCoins, userId);

    if (Number(update.changes) !== 1) {
      throw new Error("تعذر تحديث رصيد المستخدم");
    }

    const balance = Number(
      db.prepare("SELECT coins FROM users WHERE id = ?").get(userId).coins
    );

    db.prepare(
      "INSERT INTO daily_login_rewards (user_id, reward_day, coins, created_at, streak_day) VALUES (?, ?, ?, ?, ?)"
    ).run(userId, today, rewardCoins, now, streakDay);

    db.prepare(
      "INSERT INTO wallet_transactions (user_id, type, amount, balance_after, description, reference, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
    ).run(userId, "daily_login_reward", rewardCoins, balance,
      "مكافأة تسجيل الدخول اليومية - اليوم " + streakDay,
      "daily_login:" + today, now);

    db.exec("COMMIT");
    transactionStarted = false;

    return { rewarded: true, coins: rewardCoins, balance, streakDay };
  } catch (error) {
    if (transactionStarted) {
      try { db.exec("ROLLBACK"); } catch (_) {}
    }
    throw error;
  }
}

function emitHandRequestsToHost(room) {
  const state = roomStates.get(room);
  if (!state || !state.hostId) return;

  const requests = [];
  for (const userId of state.handRequests) {
    const member = state.members.get(userId);
    if (member) {
      requests.push({ userId, name: member.name });
    } else {
      state.handRequests.delete(userId);
    }
  }

  io.to(state.hostId).emit('handRequestsUpdate', { room, requests });
}

function cleanupRoomMembership(socket, room) {
  const cleanupKey = room + ':' + socket.id;
  if (roomMembershipCleanups.has(cleanupKey)) {
    return roomMembershipCleanups.get(cleanupKey);
  }
  const initialState = roomStates.get(room);
  if (initialState && initialState.hostId === socket.id) {
    console.log('[تشخيص] بدء نقل المضيف:', room, 'socket:', socket.id);
    roomHostTransfers.add(room);
  }

  const cleanupPromise = enqueueRoomCleanup(room, async () => {
    socket.leave(room);

    const state = roomStates.get(room);
    if (!state) return;

    const member = state.members.get(socket.id);

    if (roomService && member && member.identity) {
      try {
        await roomService.removeParticipant(room, member.identity);
      } catch (error) {
        console.error('خطأ إزالة المستخدم من LiveKit:', error.message);
      }
    }

    const wasInRoom = state.members.delete(socket.id);
    const wasSpeaker = state.speakers.delete(socket.id);
    const hadRequest = state.handRequests.delete(socket.id);
    const wasHost = state.hostId === socket.id;

    if (wasHost) {
      state.hostId = null;
      state.handRequests.clear();

      const nextHost = state.members.entries().next();

      if (!nextHost.done) {
        const [nextHostId, nextHostMember] = nextHost.value;
        state.speakers.delete(nextHostId);

        if (roomService && nextHostMember.identity) {
          try {
            await roomService.updateParticipant(room, nextHostMember.identity, {
              permission: {
                canPublish: true,
                canSubscribe: true,
                canPublishData: true
              }
            });
            if (state.members.has(nextHostId)) {
              state.hostId = nextHostId;
            }
          } catch (error) {
            console.error('خطأ نقل صلاحيات المضيف:', error.message);
            try {
              await roomService.removeParticipant(room, nextHostMember.identity);
              nextHostMember.identity = null;
            } catch (removeError) {
              console.error('تعذر عزل جلسة المضيف الجديد:', removeError.message);
            }
          }
        } else {
          state.hostId = nextHostId;
        }
      }
    }

    if (state.members.size === 0) {
      roomStates.delete(room);
    } else if (wasInRoom || wasSpeaker || hadRequest || wasHost) {
      emitRoomState(room);
      if ((wasHost || hadRequest) && state.hostId) {
        emitHandRequestsToHost(room);
      }
    }

    broadcastRoomListAndCounts();
  });

  const trackedCleanup = cleanupPromise.finally(() => {
    if (roomMembershipCleanups.get(cleanupKey) === trackedCleanup) {
      roomMembershipCleanups.delete(cleanupKey);
    }
  });
  roomMembershipCleanups.set(cleanupKey, trackedCleanup);
  return trackedCleanup;
}
io.on('connection', (socket) => {
  console.log('مستخدم جديد:', socket.id);
  socket.on('authenticate', (token, reply) => {
    const respond = typeof reply === 'function' ? reply : () => {};
    const user = getUserFromToken(token);
    if (!user) {
      socket.data.user = null;
      return respond({ ok: false, error: 'الجلسة غير صالحة، سجل الدخول مجددًا' });
    }
    socket.data.user = user;
    respond({ ok: true, user: {
      id: user.id,
      username: user.username,
      displayName: user.display_name,
      isAdmin: isWakiAdmin(user)
    }});
  });

  socket.on('requestLiveKitToken', async (payload, reply) => {
    const respond = typeof reply === 'function' ? reply : () => {};
    if (!socket.data.user) return respond({ ok: false, error: 'يجب تسجيل الدخول أولاً' });
    const room = normalizeRoomName(payload && payload.room);

    if (!room) {
      return respond({ ok: false, error: 'اسم الغرفة غير صالح' });
    }
    if (!isLiveKitConfigured) {
      return respond({ ok: false, error: 'إعدادات LiveKit غير مكتملة' });
    }

    const state = roomStates.get(room);
    const member = state ? state.members.get(socket.id) : null;

    if (!socket.rooms.has(room) || !state || !member) {
      return respond({ ok: false, error: 'يجب دخول الغرفة أولاً' });
    }

    if (roomHostTransfers.has(room)) {
      console.log('[تشخيص القفل] الغرفة:', room, '| العضو:', socket.id, '| المضيف الحالي:', state.hostId, '| الأعضاء:', state.members.size, '| قائمة التنظيف:', roomCleanupQueues.has(room));
      return respond({ ok: false, error: 'جارٍ نقل صلاحيات المضيف، حاول بعد لحظات' });
    }

    const isHost = state.hostId === socket.id;
    const isSpeaker = state.speakers.has(socket.id);

    try {
      const identity = (isHost ? 'host-' : 'listener-') + crypto.randomUUID();

      const token = new AccessToken(LIVEKIT_API_KEY, LIVEKIT_API_SECRET, {
        identity,
        name: member.name,
        ttl: '10m'
      });

      token.addGrant({
        roomJoin: true,
        room,
        canSubscribe: true,
        canPublish: isHost || isSpeaker,
        canPublishData: isHost || isSpeaker
      });

      const jwt = await token.toJwt();

      const currentState = roomStates.get(room);
      const currentMember = currentState ? currentState.members.get(socket.id) : null;

      if (!socket.connected || !socket.rooms.has(room) ||
          currentState !== state || currentMember !== member) {
        return respond({ ok: false, error: 'انتهت جلسة الغرفة، حاول الدخول مجددًا' });
      }

      const currentIsHost = currentState.hostId === socket.id;
      const currentIsSpeaker = currentState.speakers.has(socket.id);

      if (currentIsHost !== isHost || currentIsSpeaker !== isSpeaker) {
        return respond({ ok: false, error: 'تغيرت صلاحياتك، حاول مجددًا' });
      }

      member.identity = identity;
      emitRoomState(room);

      return respond({
        ok: true,
        serverUrl: LIVEKIT_URL,
        identity,
        name: member.name,
        isHost,
        token: jwt
      });
    } catch (error) {
      console.error('خطأ إصدار الرمز:', error.message);
      return respond({ ok: false, error: 'تعذر إصدار رمز الدخول' });
    }
  });

  socket.emit('roomCounts', getRoomCounts());
  socket.emit('roomList', buildRoomList());

  socket.on('createRoom', (payload) => {
    if (!socket.data.user) {
      socket.emit('createRoomError', {
        message: 'إنشاء الغرف يتطلب تسجيل الدخول أولاً'
      });
      return;
    }
    const rawName = payload && typeof payload === 'object' ? payload.name : '';
    const room = normalizeRoomName(rawName);
    if (!room) {
      socket.emit('createRoomError', { message: 'اكتب اسم الغرفة أولاً' });
      return;
    }

    if (roomsCatalog.has(room)) {
      socket.emit('createRoomError', { message: 'يوجد غرفة بهذا الاسم بالفعل' });
      return;
    }

    if (roomsCatalog.size >= MAX_TOTAL_ROOMS) {
      socket.emit('createRoomError', { message: 'تم الوصول للحد الأقصى للغرف حاليًا' });
      return;
    }

    const type = payload && payload.type === 'خاصة' ? 'خاصة' : 'عامة';
    const creatorName = normalizeDisplayName(payload && payload.creatorName);
    const rawPassword = type === 'خاصة' && payload && typeof payload.password === 'string'
      ? payload.password.trim().slice(0, 32)
      : '';

    const meta = {
      name: room,
    ownerUserId: socket.data.user.id,
      type,
      icon: type === 'خاصة' ? '🔒' : '🎙️',
      createdBy: creatorName,
      creatorSocketId: socket.id,
      passwordHash: rawPassword ? hashPassword(rawPassword) : null,
      isDefault: false,
      createdAt: Date.now()
    };

    db.prepare("INSERT INTO rooms (name, owner_user_id, type, icon, created_by, password_hash, is_default, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?)").run(meta.name, meta.ownerUserId, meta.type, meta.icon, meta.createdBy, meta.passwordHash, meta.createdAt);
    roomsCatalog.set(room, meta);
    broadcastRoomListAndCounts();
    socket.emit('roomCreated', { room: buildPublicRoomInfo(meta) });
  });

  socket.on('deleteRoom', (roomName) => {
    if (!isWakiAdmin(socket.data.user)) {
      socket.emit('createRoomError', { message: 'حذف الغرف متاح لمدير التطبيق فقط' });
      return;
    }

    const room = normalizeRoomName(roomName);
    const meta = roomsCatalog.get(room);
    if (!meta) {
      socket.emit('createRoomError', { message: 'الغرفة غير موجودة' });
      return;
    }

    const state = roomStates.get(room);
    if (state) {
      for (const memberId of state.members.keys()) {
        const memberSocket = io.sockets.sockets.get(memberId);
        if (memberSocket) {
          memberSocket.leave(room);
          memberSocket.emit('removedFromDeletedRoom', { room });
        }
      }
    }

    db.prepare("DELETE FROM rooms WHERE name = ?").run(room);
    roomsCatalog.delete(room);
    roomStates.delete(room);
    broadcastRoomListAndCounts();
    socket.emit('roomDeleted', { room, byAdmin: true });
  });

  socket.on('joinRoom', async (payload) => {
    const rawRoom = typeof payload === 'string' ? payload : payload && payload.room;
    const rawName = payload && typeof payload === 'object' ? payload.name : '';
    const rawPassword = payload && typeof payload === 'object' && typeof payload.password === 'string'
      ? payload.password.trim()
      : '';
    const room = normalizeRoomName(rawRoom);
    if (!socket.data.user) {
      socket.emit('joinError', {
        room,
        code: 'AUTH_REQUIRED',
        message: 'يجب تسجيل الدخول أولاً'
      });
      return;
    }
    const displayName = normalizeDisplayName(socket.data.user.display_name);
    if (!room) return;

    const meta = roomsCatalog.get(room);
    if (!meta) {
      socket.emit('joinError', {
        room,
        code: 'ROOM_NOT_FOUND',
        message: 'هذه الغرفة غير موجودة'
      });
      return;
    }

    if (meta.type === 'خاصة' && meta.passwordHash && meta.ownerUserId !== socket.data.user.id) {
      if (!rawPassword) {
        socket.emit('joinError', {
          room,
          code: 'PASSWORD_REQUIRED',
          message: 'هذه الغرفة خاصة وتحتاج إلى رمز دخول'
        });
        return;
      }
      if (!verifyPassword(rawPassword, meta.passwordHash)) {
        socket.emit('joinError', {
          room,
          code: 'WRONG_PASSWORD',
          message: 'رمز الدخول غير صحيح'
        });
        return;
      }
    }

    while (roomCleanupQueues.has(room)) {
      const pendingCleanup = roomCleanupQueues.get(room);
      try {
        await pendingCleanup;
      } catch (error) {
        console.error('خطأ انتظار تنظيف الغرفة:', error.message);
      }
    }

    socket.join(room);
    const state = getOrCreateRoomState(room);

    const existingMember = state.members.get(socket.id);
    state.members.set(socket.id, {
      name: displayName,
      accountId: socket.data.user?.id || null,
      identity: existingMember ? existingMember.identity : null,
      joinedAt: existingMember?.joinedAt || Date.now(),
      lastXpRewardAt: existingMember?.lastXpRewardAt || Date.now()
    });

    if (state.speakers.has(socket.id)) {
      state.speakers.get(socket.id).name = displayName;
    }

    let isHost = false;
    if (state.hostId === socket.id) {
      isHost = true;
    } else if (
      !roomHostTransfers.has(room) &&
      !state.hostId &&
      meta.ownerUserId !== null &&
      meta.ownerUserId !== undefined &&
      meta.ownerUserId === socket.data.user.id
    ) {
      state.hostId = socket.id;
      state.speakers.delete(socket.id);
      state.handRequests.delete(socket.id);
      isHost = true;
    }

    socket.emit('roomJoined', {
      room,
      name: displayName,
      isHost,
      message: isHost ? 'أنت مضيف الغرفة' : 'تم الاتصال بالغرفة'
    });

    socket.to(room).emit('userJoined', {
      name: displayName,
      message: 'انضم ' + displayName + ' إلى الغرفة'
    });

    emitRoomState(room);
    if (isHost) {
      emitHandRequestsToHost(room);
    }
    broadcastRoomListAndCounts();
  });

  socket.on('raiseHandRequest', (roomName) => {
    const room = normalizeRoomName(roomName);
    if (!room || !socket.rooms.has(room)) return;

    const state = roomStates.get(room);
    if (!state || !state.hostId || state.hostId === socket.id) return;
    if (state.speakers.has(socket.id)) return;
    if (state.handRequests.has(socket.id)) return;

    const member = state.members.get(socket.id);
    if (!member) return;

    state.handRequests.add(socket.id);
    emitHandRequestsToHost(room);

    io.to(state.hostId).emit('handRequest', {
      room,
      userId: socket.id,
      name: member.name
    });
  });

  socket.on('acceptSpeaker', async (data) => {
    if (!data || typeof data.room !== 'string' || typeof data.userId !== 'string') return;

    const room = normalizeRoomName(data.room);
    const state = roomStates.get(room);
    if (!state || state.hostId !== socket.id) return;
    if (!state.handRequests.has(data.userId)) return;

    const targetSocket = io.sockets.sockets.get(data.userId);
    const targetMember = state.members.get(data.userId);

    if (!targetSocket || !targetSocket.rooms.has(room) || !targetMember || !targetMember.identity) {
      state.handRequests.delete(data.userId);
      emitHandRequestsToHost(room);
      socket.emit('speakerError', { room, message: 'المستخدم غير متصل بالغرفة حاليًا' });
      return;
    }

    const existingSpeaker = state.speakers.get(data.userId);
    const seat = existingSpeaker ? existingSpeaker.seat : findAvailableSeat(state);
    if (!seat) {
      socket.emit('speakerError', { room, message: 'جميع مقاعد المتحدثين ممتلئة (4/4)' });
      return;
    }

    if (!roomService) {
      socket.emit('speakerError', { room, message: 'إعدادات LiveKit غير مكتملة' });
      return;
    }

    try {
      await roomService.updateParticipant(room, targetMember.identity, {
        permission: {
          canPublish: true,
          canSubscribe: true,
          canPublishData: true
        }
      });

      state.handRequests.delete(data.userId);
      state.speakers.set(data.userId, { seat, name: targetMember.name });

      io.to(data.userId).emit('speakerApproved', { room, seat });
      emitRoomState(room);
      emitHandRequestsToHost(room);
    } catch (error) {
      console.error('خطأ منح صلاحية المتحدث:', error.message);
      socket.emit('speakerError', { room, message: 'تعذر منح صلاحية التحدث للمستخدم' });
    }
  });

  socket.on('rejectSpeaker', (data) => {
    if (!data || typeof data.room !== 'string' || typeof data.userId !== 'string') return;

    const room = normalizeRoomName(data.room);
    const state = roomStates.get(room);
    if (!state || state.hostId !== socket.id) return;

    if (state.handRequests.delete(data.userId)) {
      io.to(data.userId).emit('speakerRejected', { room });
      emitHandRequestsToHost(room);
    }
  });

  socket.on('muteSpeaker', async (data) => {
    if (!data || typeof data.room !== 'string' || typeof data.userId !== 'string') return;

    const room = normalizeRoomName(data.room);
    const state = roomStates.get(room);
    if (!state || state.hostId !== socket.id) return;
    if (!state.speakers.has(data.userId)) return;

    const targetMember = state.members.get(data.userId);
    if (!targetMember || !targetMember.identity) return;

    if (!roomService) {
      socket.emit('speakerError', { room, message: 'إعدادات LiveKit غير مكتملة' });
      return;
    }

    try {
      const participant = await roomService.getParticipant(room, targetMember.identity);
      const audioTracks = (participant.tracks || []).filter(
        (t) => t.type === 0 || t.type === 'AUDIO' || t.source === 2 || t.source === 'MICROPHONE'
      );

      for (const track of audioTracks) {
        await roomService.mutePublishedTrack(room, targetMember.identity, track.sid, true);
      }

      io.to(data.userId).emit('speakerMuted', { room });
      socket.emit('speakerNotice', { room, message: 'تم كتم ميكروفون ' + targetMember.name });
    } catch (error) {
      console.error('خطأ كتم المتحدث:', error.message);
      socket.emit('speakerError', { room, message: 'تعذر كتم ميكروفون المتحدث' });
    }
  });

  socket.on('removeSpeaker', async (data) => {
    if (!data || typeof data.room !== 'string' || typeof data.userId !== 'string') return;

    const room = normalizeRoomName(data.room);
    const state = roomStates.get(room);
    if (!state || state.hostId !== socket.id) return;
    if (!state.speakers.has(data.userId)) return;

    const targetMember = state.members.get(data.userId);
    if (!targetMember || !targetMember.identity) {
      state.speakers.delete(data.userId);
      emitRoomState(room);
      return;
    }

    if (!roomService) {
      socket.emit('speakerError', { room, message: 'إعدادات LiveKit غير مكتملة' });
      return;
    }

    try {
      await roomService.updateParticipant(room, targetMember.identity, {
        permission: {
          canPublish: false,
          canSubscribe: true,
          canPublishData: false
        }
      });

      state.speakers.delete(data.userId);
      io.to(data.userId).emit('speakerRemoved', { room });
      emitRoomState(room);
      socket.emit('speakerNotice', { room, message: 'تم إنزال ' + targetMember.name + ' من المقعد' });
    } catch (error) {
      console.error('خطأ إنزال المتحدث:', error.message);
      socket.emit('speakerError', { room, message: 'تعذر إنزال المتحدث من المقعد' });
    }
  });

  socket.on('leaveRoom', (name) => {
    const room = normalizeRoomName(name);
    if (!room) return;
    cleanupRoomMembership(socket, room);
  });

  socket.on('disconnect', () => {
    const roomsToClean = [];
    for (const [room, state] of roomStates) {
      if (state.members.has(socket.id) || state.hostId === socket.id) {
        roomsToClean.push(room);
      }
    }

    for (const room of roomsToClean) {
      cleanupRoomMembership(socket, room);
    }

    console.log('غادر المستخدم:', socket.id);
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('WAKI FUN Server يعمل على المنفذ ' + PORT);
});
