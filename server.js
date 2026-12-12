require("dotenv").config();

const express = require("express");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const { Pool } = require("pg");
const webpush = require("web-push");
const path = require("path");
const crypto = require("crypto");

const app = express();
const PORT = process.env.PORT || 3000;
const APP_URL = process.env.APP_URL || `http://localhost:${PORT}`;

app.set("trust proxy", 1);
app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false
}));
app.use(express.json({ limit: "1mb" }));
app.use(rateLimit({ windowMs: 60 * 1000, limit: 120, standardHeaders: true, legacyHeaders: false }));

const pool = process.env.DATABASE_URL
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.DATABASE_URL.includes("localhost") ? false : { rejectUnauthorized: false }
    })
  : null;

const schema = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  display_name TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS appointments (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'doctor',
  provider_name TEXT NOT NULL,
  specialty TEXT,
  requested_date DATE,
  requested_time TEXT,
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'request_received',
  created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS pets (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  species TEXT,
  notes TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS reminders (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL,
  details TEXT,
  remind_at TIMESTAMPTZ NOT NULL,
  repeat_rule TEXT NOT NULL DEFAULT 'once',
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT NOT NULL,
  endpoint TEXT NOT NULL UNIQUE,
  subscription JSONB NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
`;

async function initDb() {
  if (!pool) return;
  await pool.query(schema);
  console.log("PostgreSQL schema ready");
}
const dbReady = initDb().catch(err => {
  console.error("Database initialization failed:", err.message);
  return false;
});

function requireDb(req, res, next) {
  if (!pool) return res.status(503).json({
    error: "Database is not configured. Add DATABASE_URL in Render Environment."
  });
  next();
}

// Telegram Mini App initData verification. In local browser demo, user can use demo-<random>.
// In production, set APP_URL and open through Telegram; do not trust a client-supplied user ID.
function verifyTelegramInitData(initData) {
  if (!process.env.BOT_TOKEN || !initData) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");
  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
  const secret = crypto.createHmac("sha256", "WebAppData").update(process.env.BOT_TOKEN).digest();
  const calculated = crypto.createHmac("sha256", secret).update(dataCheckString).digest("hex");
  const a = Buffer.from(calculated, "hex");
  const b = Buffer.from(hash, "hex");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  const authDate = Number(params.get("auth_date") || 0);
  if (!authDate || Date.now() / 1000 - authDate > 86400) return null;
  try {
    const user = JSON.parse(params.get("user") || "{}");
    return user.id ? { id: String(user.id), name: user.first_name || "Telegram user" } : null;
  } catch { return null; }
}

app.use("/api", async (req, res, next) => {
  const initData = req.get("x-telegram-init-data") || req.body?.initData;
  const telegramUser = verifyTelegramInitData(initData);
  if (telegramUser) {
    req.user = telegramUser;
    if (pool) pool.query(
      "INSERT INTO users(id, display_name) VALUES($1,$2) ON CONFLICT(id) DO UPDATE SET display_name=EXCLUDED.display_name",
      [telegramUser.id, telegramUser.name]
    ).catch(err => console.error("User upsert:", err.message));
  } else if (process.env.NODE_ENV === "production") {
    return res.status(401).json({ error: "Open NOVA from its Telegram bot to authenticate." });
  } else {
    req.user = { id: "local-demo", name: "Demo user" };
  }
  next();
});

app.get("/api/status", (req, res) => res.json({
  app: "NOVA",
  version: "4.0.0",
  status: "ok",
  databaseConfigured: Boolean(pool),
  aiConfigured: Boolean(process.env.OPENAI_API_KEY),
  mapsConfigured: Boolean(process.env.GOOGLE_MAPS_API_KEY),
  pushConfigured: Boolean(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY)
}));

// User's own appointments
app.get("/api/appointments", requireDb, async (req, res) => {
  const r = await pool.query(
    "SELECT id,kind,provider_name,specialty,requested_date,requested_time,notes,status,created_at FROM appointments WHERE user_id=$1 ORDER BY created_at DESC",
    [req.user.id]
  );
  res.json(r.rows);
});
app.post("/api/appointments", requireDb, async (req, res) => {
  const { kind="doctor", providerName, specialty="", date=null, time="", notes="" } = req.body || {};
  if (!providerName || !String(providerName).trim()) return res.status(400).json({ error: "Choose a clinic or provider." });
  const r = await pool.query(
    `INSERT INTO appointments(user_id,kind,provider_name,specialty,requested_date,requested_time,notes)
     VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [req.user.id, kind, String(providerName).slice(0,180), String(specialty).slice(0,120), date || null, String(time).slice(0,20), String(notes).slice(0,1000)]
  );
  res.status(201).json(r.rows[0]);
});

// Pets
app.get("/api/pets", requireDb, async (req, res) => {
  const r = await pool.query("SELECT * FROM pets WHERE user_id=$1 ORDER BY id DESC", [req.user.id]);
  res.json(r.rows);
});
app.post("/api/pets", requireDb, async (req, res) => {
  const { name, species="", notes="" } = req.body || {};
  if (!name || !String(name).trim()) return res.status(400).json({ error: "Pet name is required." });
  const r = await pool.query(
    "INSERT INTO pets(user_id,name,species,notes) VALUES($1,$2,$3,$4) RETURNING *",
    [req.user.id, String(name).slice(0,100), String(species).slice(0,80), String(notes).slice(0,500)]
  );
  res.status(201).json(r.rows[0]);
});

// Reminders are stored in PostgreSQL. Push requires HTTPS, permission and VAPID keys.
app.get("/api/reminders", requireDb, async (req, res) => {
  const r = await pool.query("SELECT * FROM reminders WHERE user_id=$1 ORDER BY remind_at", [req.user.id]);
  res.json(r.rows);
});
app.post("/api/reminders", requireDb, async (req, res) => {
  const { title, details="", remindAt, repeatRule="once" } = req.body || {};
  const when = new Date(remindAt);
  if (!title || !remindAt || Number.isNaN(when.getTime())) return res.status(400).json({ error: "Enter a reminder and valid date/time." });
  if (when.getTime() < Date.now() - 60000) return res.status(400).json({ error: "Choose a future time." });
  const r = await pool.query(
    "INSERT INTO reminders(user_id,title,details,remind_at,repeat_rule) VALUES($1,$2,$3,$4,$5) RETURNING *",
    [req.user.id, String(title).slice(0,140), String(details).slice(0,500), when.toISOString(), ["once","daily","weekly"].includes(repeatRule) ? repeatRule : "once"]
  );
  res.status(201).json(r.rows[0]);
});
app.delete("/api/reminders/:id", requireDb, async (req, res) => {
  await pool.query("DELETE FROM reminders WHERE id=$1 AND user_id=$2", [req.params.id, req.user.id]);
  res.json({ ok: true });
});

// Save a browser push subscription.
app.get("/api/push/public-key", (req, res) => {
  res.json({ publicKey: process.env.VAPID_PUBLIC_KEY || null });
});
app.post("/api/push/subscribe", requireDb, async (req, res) => {
  const sub = req.body?.subscription;
  if (!sub?.endpoint || !sub?.keys) return res.status(400).json({ error: "Invalid push subscription." });
  await pool.query(
    `INSERT INTO push_subscriptions(user_id,endpoint,subscription) VALUES($1,$2,$3)
     ON CONFLICT(endpoint) DO UPDATE SET user_id=EXCLUDED.user_id, subscription=EXCLUDED.subscription`,
    [req.user.id, sub.endpoint, JSON.stringify(sub)]
  );
  res.json({ ok: true });
});

if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT || "mailto:admin@example.com",
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY
  );
}

// A simple polling worker. Free Render instances can sleep; use an always-on worker/cron for dependable delivery.
let reminderWorkerBusy = false;
async function deliverDueReminders() {
  if (!pool || !process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY || reminderWorkerBusy) return;
  reminderWorkerBusy = true;
  try {
    const due = await pool.query(
      `SELECT r.*, p.subscription, p.endpoint FROM reminders r
       JOIN push_subscriptions p ON p.user_id=r.user_id
       WHERE r.active=TRUE AND r.remind_at <= NOW()
       ORDER BY r.remind_at LIMIT 50`
    );
    const handled = new Set();
    for (const row of due.rows) {
      const key = `${row.id}:${row.endpoint}`;
      if (handled.has(key)) continue;
      handled.add(key);
      try {
        await webpush.sendNotification(row.subscription, JSON.stringify({
          title: "NOVA reminder",
          body: row.title + (row.details ? ` — ${row.details}` : ""),
          url: "/"
        }));
      } catch (e) {
        if (e.statusCode === 404 || e.statusCode === 410) {
          await pool.query("DELETE FROM push_subscriptions WHERE endpoint=$1", [row.endpoint]);
        }
      }
      if (row.repeat_rule === "daily") {
        await pool.query("UPDATE reminders SET remind_at=remind_at + INTERVAL '1 day' WHERE id=$1", [row.id]);
      } else if (row.repeat_rule === "weekly") {
        await pool.query("UPDATE reminders SET remind_at=remind_at + INTERVAL '7 days' WHERE id=$1", [row.id]);
      } else {
        await pool.query("UPDATE reminders SET active=FALSE WHERE id=$1", [row.id]);
      }
    }
  } catch (e) { console.error("Reminder worker:", e.message); }
  finally { reminderWorkerBusy = false; }
}
setInterval(deliverDueReminders, 30000);

// AI assistant. Keep API key on server; never expose it to the browser.
app.post("/api/ai", async (req, res) => {
  if (!process.env.OPENAI_API_KEY) return res.status(503).json({ error: "AI is not configured yet. Add OPENAI_API_KEY in Render Environment." });
  const message = String(req.body?.message || "").trim().slice(0, 4000);
  if (!message) return res.status(400).json({ error: "Write a question first." });
  try {
    const base = (process.env.AI_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "");
    const response = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${process.env.OPENAI_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: process.env.AI_MODEL || "gpt-4o-mini",
        messages: [
          { role: "system", content: "You are NOVA, a cautious general health information assistant. Do not diagnose, prescribe, change medication doses, or replace a clinician. For urgent or severe symptoms, advise contacting local emergency services or a qualified clinician. Do not ask for unnecessary identifying information. You may also answer general pet-care questions but direct urgent animal health concerns to a veterinarian." },
          { role: "user", content: message }
        ],
        temperature: 0.3
      })
    });
    const data = await response.json();
    if (!response.ok) return res.status(502).json({ error: data.error?.message || "AI provider request failed." });
    res.json({ answer: data.choices?.[0]?.message?.content || "I could not prepare an answer." });
  } catch (e) {
    console.error("AI request:", e.message);
    res.status(502).json({ error: "Could not reach the AI service." });
  }
});

// Nearby places using Google Places API (New). Requires API key and enabled Places API.
app.get("/api/places", async (req, res) => {
  if (!process.env.GOOGLE_MAPS_API_KEY) return res.status(503).json({ error: "Maps search is not configured yet. Add GOOGLE_MAPS_API_KEY." });
  const lat = Number(req.query.lat), lng = Number(req.query.lng);
  const kind = String(req.query.kind || "doctor");
  const radius = Math.min(Math.max(Number(req.query.radius) || 5000, 500), 50000);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat)>90 || Math.abs(lng)>180) {
    return res.status(400).json({ error: "Location permission is required to search nearby." });
  }
  const includedType = ({
    doctor: "doctor", clinic: "medical_clinic", vet: "veterinary_care"
  })[kind] || "doctor";
  try {
    const response = await fetch("https://places.googleapis.com/v1/places:searchNearby", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": process.env.GOOGLE_MAPS_API_KEY,
        "X-Goog-FieldMask": "places.id,places.displayName,places.formattedAddress,places.location,places.rating,places.googleMapsUri,places.nationalPhoneNumber"
      },
      body: JSON.stringify({
        includedTypes: [includedType],
        maxResultCount: 20,
        locationRestriction: { circle: { center: { latitude: lat, longitude: lng }, radius } }
      })
    });
    const data = await response.json();
    if (!response.ok) return res.status(502).json({ error: data.error?.message || "Places search failed." });
    res.json((data.places || []).map(p => ({
      id: p.id, name: p.displayName?.text || "Clinic",
      address: p.formattedAddress || "",
      lat: p.location?.latitude, lng: p.location?.longitude,
      rating: p.rating || null, phone: p.nationalPhoneNumber || "",
      mapUrl: p.googleMapsUri || ""
    })));
  } catch (e) {
    res.status(502).json({ error: "Could not search nearby places." });
  }
});

// Telegram /start reply with a Mini App button.
app.post("/telegram/webhook", async (req, res) => {
  res.sendStatus(200);
  const msg = req.body?.message;
  if (!msg?.text?.startsWith("/start") || !process.env.BOT_TOKEN || !process.env.APP_URL) return;
  try {
    await fetch(`https://api.telegram.org/bot${process.env.BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: msg.chat.id,
        text: "Добро пожаловать в NOVA! Откройте приложение кнопкой ниже.",
        reply_markup: { keyboard: [[{ text: "Открыть NOVA", web_app: { url: APP_URL } }]], resize_keyboard: true }
      })
    });
  } catch (e) { console.error("Telegram send:", e.message); }
});

app.use(express.static(path.join(__dirname, "public")));
app.get("*", (req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));

app.listen(PORT, () => console.log(`NOVA 4.0 listening on ${PORT}`));
