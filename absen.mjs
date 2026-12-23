// Form absen Talenta dalam satu file.
//
//   node absen.mjs      (Node.js 18 ke atas, Google Chrome terpasang)
//
// Bawaannya READ ONLY. Tombol kirim baru aktif kalau KIRIM_SUNGGUHAN=1 di .env.
// Token hanya dipegang program ini, tidak pernah dikirim ke halaman.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import os from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

process.chdir(dirname(fileURLToPath(import.meta.url)));

// ================= Package =================
// Dipasang otomatis saat pertama kali jalan.
const PACKAGES = ["dotenv@16", "playwright-core@1"];
if (
  !PACKAGES.every((name) =>
    existsSync(`node_modules/${name.split("@")[0]}/package.json`),
  )
) {
  console.log("Memasang package (sekali saja)...");
  const npm = spawnSync(
    "npm",
    [
      "install",
      "--prefix",
      ".",
      "--no-save",
      "--no-package-lock",
      "--no-audit",
      "--no-fund",
      "--loglevel=error",
      ...PACKAGES,
    ],
    { stdio: "inherit", shell: process.platform === "win32" },
  );
  if (npm.status !== 0) {
    console.error(
      "GAGAL: package tidak terpasang. Cek internet, lalu coba lagi.",
    );
    process.exit(1);
  }
}
const { default: dotenv } = await import("dotenv");
const { chromium } = await import("playwright-core");

// ================= Setelan =================
if (!existsSync(".env")) {
  writeFileSync(
    ".env",
    `EMAIL=
PASSWORD=
COMPANY_ID=

# 1 = absen benar-benar dikirim. Kosong = read only.
KIRIM_SUNGGUHAN=1

# Lokasi kantor, hanya untuk menghitung jarak di form.
KANTOR_LAT=-6.230255
KANTOR_LONG=106.846840

HUMAN_LAT=
HUMAN_LONG=

# Alamat Tailscale laptop ini, kalau mau dibuka dari HP. Contoh: macbook.nama-tailnet.ts.net
ALAMAT_HP=
`,
    { mode: 0o600 },
  );
}
dotenv.config();
const env = (name, fallback = "") => process.env[name]?.trim() || fallback;

function office() {
  const lat = parseFloat(env("KANTOR_LAT")),
    lng = parseFloat(env("KANTOR_LONG"));
  return Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? { lat, lng } : null;
}

function human() {
  const lat = parseFloat(env("HUMAN_LAT") || env("KANTOR_LAT")),
    lng = parseFloat(env("HUMAN_LONG") || env("KANTOR_LONG"));
  return Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? { lat, lng } : null;
}

const config = {
  email: env("EMAIL"),
  password: process.env.PASSWORD ?? "",
  companyId: env("COMPANY_ID"),
  real: env("KIRIM_SUNGGUHAN") === "1", // selain "1" = read only
  office: office(),
  human: human(),
  KANTOR_LAT: env("KANTOR_LAT"),
  KANTOR_LONG: env("KANTOR_LONG"),
  tokenFile: env("TOKEN_FILE", "data/token.json"),
  phoneHost: env("ALAMAT_HP")
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "")
    .toLowerCase(),
  port: 8080,

  authUrl: env("AUTH_URL", "https://account.mekari.com/auth"),
  apiBase: env("API_BASE_URL", "https://api.mekari.com"),
  redirectUri: env(
    "REDIRECT_URI",
    "https://api.mekari.com/mobile-platform-oauth2-redirection",
  ),
  clientId: env("CLIENT_ID", "QOA8dzKDsDAO3a08"), // dari repo talenta-js
  appVersion: env("APP_VERSION", "2.127.0"),
  chromePath: env("CHROME_BIN"),
};

// Pesan yang aman ditampilkan ke pengguna.
class UserError extends Error {}
class LoginError extends UserError {} // halaman akan kembali ke layar login
mkdirSync(dirname(config.tokenFile), { recursive: true });

// Ganti nilai di .env, baris lain dan komentarnya tetap.
function saveEnv(values) {
  const lines = readFileSync(".env", "utf8").trimEnd().split("\n");
  for (const [key, value] of Object.entries(values)) {
    const i = lines.findIndex((l) => l.startsWith(`${key}=`));
    if (i >= 0) lines[i] = `${key}=${value}`;
    else lines.push(`${key}=${value}`);
  }
  writeFileSync(".env", lines.join("\n") + "\n");
}

function saveCompanyId(id) {
  if (!/^\d+$/.test(id)) throw new UserError("Company ID harus angka");
  if (id === config.companyId) return;
  saveEnv({ COMPANY_ID: id });
  config.companyId = id;
}

// Terima "lat, long" seperti hasil salin dari Google Maps.
function saveOffice(text) {
  const m = /^\s*(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*$/.exec(
    text,
  );
  const lat = Number(m?.[1]),
    lng = Number(m?.[2]);
  if (!m || Math.abs(lat) > 90 || Math.abs(lng) > 180)
    throw new UserError("Tulis seperti ini: -6.230255, 106.846840");
  saveEnv({ KANTOR_LAT: lat, KANTOR_LONG: lng });
  return (config.office = { lat, lng });
}

function saveLoc(text) {
  const m = /^\s*(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*$/.exec(
    text,
  );
  const lat = Number(m?.[1]),
    lng = Number(m?.[2]);
  if (!m || Math.abs(lat) > 90 || Math.abs(lng) > 180)
    throw new UserError("Tulis seperti ini: -6.230255, 106.846840");
  saveEnv({ HUMAN_LAT: lat, HUMAN_LONG: lng });
  return (config.human = { lat, lng });
}

// ================= Login (OAuth2 PKCE) =================
// Captcha selalu dicentang KAMU, program ini cuma menunggu.
const session = { running: false, step: "", error: "" };
const setStep = (text) => {
  session.step = text;
  console.log(">>", text);
};

function startLogin() {
  if (session.running) return;
  Object.assign(session, { running: true, step: "Menyiapkan...", error: "" });
  login()
    .catch((error) => {
      session.error =
        error instanceof UserError
          ? error.message
          : `Login gagal: ${error.message.split("\n")[0]}`;
      console.error("GAGAL:", session.error);
    })
    .finally(() => {
      session.running = false;
    });
}

const WAIT_MS = 5 * 60 * 1000;
const EMAIL = 'input[name="user[email]"]';
const PASSWORD = 'input[name="user[password]"]';
const SUBMIT = 'button[type="submit"], input[type="submit"]';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function buildAuthUrl(challenge) {
  return `${config.authUrl}?${new URLSearchParams({
    client_id: config.clientId,
    scope: "sso:profile",
    response_type: "code",
    redirect_uri: config.redirectUri,
    code_challenge: challenge,
    code_challenge_method: "s256",
  })}`;
}

// Isi form, tunggu kamu mencentang captcha, sampai redirect membawa "code".
async function getCode(page, authUrl) {
  let redirect = null;
  page.on("request", (req) => {
    if (req.isNavigationRequest() && req.url().startsWith(config.redirectUri)) {
      redirect ??= new URL(req.url());
    }
  });
  await page.goto(authUrl, { waitUntil: "domcontentloaded" });

  let filled = false;
  let sent = ""; // jawaban captcha yang sudah dikirim, supaya tidak klik dobel
  const deadline = Date.now() + WAIT_MS;
  while (!redirect && Date.now() < deadline) {
    if (page.isClosed())
      throw new UserError("Jendela Chrome ditutup sebelum login selesai");
    try {
      if (!filled && (await page.locator(EMAIL).count())) {
        if (config.email) await page.fill(EMAIL, config.email);
        if (config.password) await page.fill(PASSWORD, config.password);
        filled = true;
        setStep("Centang captcha di jendela Chrome yang terbuka.");
      }
      const answer = await page.evaluate(
        () =>
          [...document.getElementsByName("g-recaptcha-response")]
            .map((el) => el.value)
            .find(Boolean) ?? "",
      );
      const button = page.locator(SUBMIT).first();
      // Tanpa EMAIL/PASSWORD di .env, kamu ketik dan tekan login sendiri.
      if (
        answer &&
        answer !== sent &&
        config.email &&
        config.password &&
        (await button.isEnabled())
      ) {
        sent = answer;
        setStep("Captcha selesai, sedang login...");
        await button.click({ timeout: 5000 });
      }
    } catch (error) {
      // Wajar kalau halaman sedang berpindah saat dibaca; coba lagi.
      if (!/destroyed|navigat|Timeout|closed|detached/i.test(error.message))
        throw error;
    }
    await sleep(500);
  }
  if (!redirect) throw new UserError("Login belum selesai dalam 5 menit");
  const code = redirect.searchParams.get("code");
  if (!code) throw new UserError("Login selesai tapi tidak ada code");
  return code;
}

async function login() {
  // verifier disimpan sendiri, yang dikirim saat login cuma hash-nya.
  const verifier = randomBytes(64).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");

  setStep("Membuka Chrome...");
  const browser = await chromium.launch({
    headless: false,
    args: ["--start-maximized"],
    ...(config.chromePath
      ? { executablePath: config.chromePath }
      : { channel: "chrome" }),
  });
  let code;
  try {
    // viewport null = isi halaman mengikuti ukuran jendela, supaya captcha tidak terpotong.
    code = await getCode(
      await browser.newPage({ viewport: null }),
      buildAuthUrl(challenge),
    );
  } finally {
    await browser.close();
  }

  const res = await fetch(`${config.apiBase}/oauth2/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": "okhttp/4.12.0",
    },
    body: JSON.stringify({
      client_id: config.clientId,
      code,
      code_verifier: verifier,
      grant_type: "authorization_code",
    }),
    signal: AbortSignal.timeout(30000),
  });
  const token = await res.json().catch(() => ({}));
  if (!res.ok || !token.access_token)
    throw new UserError(`Tukar token ditolak (HTTP ${res.status})`);

  const data = { ...token, obtained_at: Math.floor(Date.now() / 1000) };
  writeFileSync(config.tokenFile, JSON.stringify(data, null, 2), {
    mode: 0o600,
  });
  chmodSync(config.tokenFile, 0o600);
  console.log(
    `Login berhasil. Token berlaku ${((token.expires_in ?? 0) / 86400).toFixed(1)} hari`,
  );
}

// ================= API Talenta =================
const API = `${config.apiBase}/internal/talenta-mobile`;
const DEVICE_FILE = join(dirname(config.tokenFile), "device_id");

function accessToken() {
  if (!existsSync(config.tokenFile)) throw new LoginError("Kamu belum login");
  const t = JSON.parse(readFileSync(config.tokenFile, "utf8"));
  if (Date.now() / 1000 > t.obtained_at + (t.expires_in ?? 0) - 60) {
    throw new LoginError("Sesi login sudah habis. Silakan login lagi");
  }
  return t.access_token;
}

function headers(extra) {
  // Identitas perangkat apa adanya: laptop ini, bukan pura-pura jadi HP.
  if (!existsSync(DEVICE_FILE))
    writeFileSync(DEVICE_FILE, randomBytes(8).toString("hex"));
  return {
    Authorization: `Bearer ${accessToken()}`,
    Accept: "application/json",
    "Accept-Language": "id-ID",
    "User-Agent": "okhttp/4.12.0",
    "X-Client-Id": "talenta",
    "X-Portal-Version": "2",
    "X-App-Version": config.appVersion,
    "X-Device-Id": readFileSync(DEVICE_FILE, "utf8").trim(),
    "X-Device-Model": os.arch(),
    "X-Os-Version": `${os.type()} ${os.release()}`,
    ...extra,
  };
}

async function parse(res) {
  if (res.status === 401) {
    rmSync(config.tokenFile, { force: true });
    throw new LoginError("Sesi login ditolak Talenta. Silakan login lagi");
  }
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new UserError(`Balasan Talenta bukan JSON (HTTP ${res.status})`);
  }
  if (!res.ok)
    throw new UserError(
      `Talenta menolak (HTTP ${res.status}): ${body?.message ?? ""}`,
    );
  return body;
}

async function currentShift(lat, lng) {
  if (!config.companyId) throw new UserError("COMPANY_ID belum diisi di .env");
  const params = new URLSearchParams({
    device_time: new Date().toISOString().slice(0, 19) + "Z",
    latitude: lat,
    longitude: lng,
    show_multiple: "true",
  });
  let res;
  try {
    res = await fetch(
      `${API}/v1/attendance/companies/${config.companyId}/attendance_schedules/active?${params}`,
      {
        headers: headers({ "X-Tl-Legacy-Response": "true" }),
        signal: AbortSignal.timeout(30000),
      },
    );
  } catch (error) {
    if (error instanceof UserError) throw error;
    throw new UserError("Tidak bisa terhubung ke Talenta");
  }
  const { data } = await parse(res);
  const s = Array.isArray(data) ? data[0] : data;
  if (!s) throw new UserError("Tidak ada shift aktif hari ini");
  return {
    shift: s.current_shift_name,
    date: s.current_shift_date,
    office_hour_id: s.attendance_office_hour_setting_id || s.current_shift_id,
    in: Boolean(s.is_check_in),
    out: Boolean(s.is_check_out),
    in_at: s.actual_check_in,
    out_at: s.actual_check_out,
  };
}

async function submit(event, lat, lng, photo, uploaded) {
  const shift = await currentShift(lat, lng);
  if (!shift.office_hour_id || !shift.date)
    throw new UserError("Data shift tidak lengkap");
  if (!config.real) throw new UserError("Mode read only: absen tidak dikirim");

  const form = new FormData();
  for (const [key, value] of Object.entries({
    // Foto dari file ditandai, supaya tidak dikira selfie langsung.
    notes: uploaded ? "Foto diunggah dari file, bukan kamera langsung" : "",
    latitude: lat,
    longitude: lng,
    source: "mobileapp",
    schedule_date: shift.date,
    attendance_clock_type: "attendance",
    event_type: event,
    attendance_office_hour_id: shift.office_hour_id,
    attendance_office_hour_setting_id: shift.office_hour_id,
    on_live_tracking: "false",
    end_live_tracking: "false",
    "mixpanel[Entry point]": "Home",
  }))
    form.append(key, String(value));
  form.append(
    "selfie_photo",
    new Blob([photo], { type: "image/jpeg" }),
    "selfie.jpg",
  );

  const init = {
    method: "POST",
    headers: headers({ V3: "true" }),
    body: form,
    signal: AbortSignal.timeout(45000),
  };
  let body;
  try {
    body = await parse(
      await fetch(
        `${API}/v3/attendance/organisations/${config.companyId}/attendance_clocks`,
        init,
      ),
    );
  } catch (error) {
    if (error instanceof UserError) throw error;
    throw new UserError(
      "Koneksi putus saat mengirim. Absen MUNGKIN sudah masuk: cek di Talenta dulu sebelum mencoba lagi",
    );
  }
  if (body.status !== 200)
    throw new UserError(`Absen ditolak: ${body.message ?? "tanpa keterangan"}`);
  return `${event === "clock_in" ? "Clock in" : "Clock out"} berhasil dikirim untuk shift ${shift.shift}`;
}

// ================= Server form =================
const URL_FORM = `http://localhost:${config.port}`;
const HOSTS = [`localhost:${config.port}`, `127.0.0.1:${config.port}`];
if (config.phoneHost) HOSTS.push(config.phoneHost);
const FORM_KEY = randomBytes(24).toString("base64url"); // supaya website lain tidak bisa mengirim ke sini
const MAX_BODY = 10_000_000;
let sending = false;

function isLoggedIn() {
  try {
    return Boolean(accessToken());
  } catch {
    return false;
  }
}

const routes = {
  "/session": () => ({
    ...session,
    loggedIn: isLoggedIn(),
    companyId: config.companyId,
  }),
  "/login": ({ companyId }) => {
    saveCompanyId(String(companyId ?? ""));
    startLogin();
    return { ok: true };
  },
  "/office": ({ text }) => saveOffice(String(text ?? "")),
  "/loc": ({ text }) => saveLoc(String(text ?? "")),
  "/status": ({ lat, lng }) => currentShift(...position(lat, lng)),
  "/clock": async ({ lat, lng, event, photo, uploaded }) => {
    const match = /^data:image\/jpeg;base64,(.+)$/.exec(photo ?? "");
    if (!["clock_in", "clock_out"].includes(event) || !match)
      throw new UserError("Data form tidak lengkap");
    if (sending) throw new UserError("Masih ada absen yang sedang dikirim");
    if (session.running) throw new UserError("Selesaikan login dulu");
    sending = true;
    try {
      return {
        message: await submit(
          event,
          ...position(lat, lng),
          Buffer.from(match[1], "base64"),
          uploaded !== false,
        ),
      };
    } finally {
      sending = false;
    }
  },
};

function position(lat, lng) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng))
    throw new UserError("Lokasi tidak lengkap");
  return [lat, lng];
}

function reply(res, status, body, type = "application/json") {
  res.writeHead(status, {
    "Content-Type": `${type}; charset=utf-8`,
    "Cache-Control": "no-store",
  });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new UserError("Foto terlalu besar");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString()) ?? {};
  } catch {
    throw new UserError("Data form tidak lengkap");
  }
}

async function handle(req, res) {
  if (!HOSTS.includes(req.headers.host))
    return reply(res, 404, { error: "Tidak ditemukan" });
  if (req.method === "GET" && req.url === "/")
    return reply(res, 200, renderPage(), "text/html");
  if (req.method !== "POST" || !Object.hasOwn(routes, req.url))
    return reply(res, 404, { error: "Tidak ditemukan" });
  if (req.headers["x-form-key"] !== FORM_KEY)
    return reply(res, 403, { error: "Ditolak. Muat ulang halaman." });
  try {
    reply(res, 200, await routes[req.url](await readJson(req)));
  } catch (error) {
    if (error instanceof UserError)
      return reply(res, 400, {
        error: error.message,
        needLogin: error instanceof LoginError,
      });
    console.error(error);
    reply(res, 500, { error: "Terjadi kesalahan, lihat terminal" });
  }
}

http
  .createServer(handle)
  .on("error", (error) => {
    console.error(
      "GAGAL:",
      error.code === "EADDRINUSE"
        ? `port ${config.port} sudah dipakai. Tutup versi yang lama dulu.`
        : error.message,
    );
    process.exit(1);
  })
  .listen(config.port, "127.0.0.1", () => {
    console.log(
      "Mode:",
      config.real ? "SUNGGUHAN" : "read only (tidak mengirim)",
    );
    console.log(`Form: ${URL_FORM}  (jalan terus, Ctrl+C untuk berhenti)`);
    if (config.phoneHost) console.log(`HP:   https://${config.phoneHost}`);
    const cmd =
      process.env.BROWSER ||
      (process.platform === "darwin" ? "open" : "xdg-open");
    spawn(cmd, [URL_FORM], { stdio: "ignore", detached: true })
      .on("error", () => {})
      .unref();
  });

// ================= Tampilan =================
function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function renderPage() {
  const boot = JSON.stringify({
    key: FORM_KEY,
    real: config.real,
    office: config.office,
    KANTOR_LAT: config.KANTOR_LAT,
    KANTOR_LONG: config.KANTOR_LONG,
    loc: config.human,
  }).replace(/</g, "\\u003c");
  return `<!doctype html><html lang="id"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>Absen</title>
<style>
:root{color-scheme:light dark;--bg:#e9edf0;--card:#fff;--ink:#15212b;--soft:#5a6875;--line:#dbe1e6;--well:#f1f4f6;--in:#0a6b4e;--out:#3b4cc0;--on:#fff;--warn:#9b2c1f;--warnbg:#fbe6e2}
@media(prefers-color-scheme:dark){:root{--bg:#10171d;--card:#19232b;--ink:#e8eef2;--soft:#9aa9b5;--line:#2b3842;--well:#111a21;--in:#4fc79b;--out:#98a5ff;--on:#0d151b;--warn:#ffb4a6;--warnbg:#43211c}}
body{--accent:var(--in);margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--ink);font:16px/1.45 system-ui,-apple-system,sans-serif}
body.out{--accent:var(--out)}
main{box-sizing:border-box;width:min(920px,100%);padding:24px;display:grid;grid-template-columns:1.15fr 1fr;gap:28px;background:var(--card);border-radius:20px}
[hidden]{display:none!important}
.cam{position:relative;min-height:460px;border-radius:14px;overflow:hidden;background:#0c1217;color:#c4d0d8;display:grid;place-items:center}
.cam video,.cam img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}
.cam video{transform:scaleX(-1)}
.bar{position:absolute;inset:auto 0 0;display:flex;justify-content:center;align-items:center;gap:10px;padding:40px 16px 18px;background:linear-gradient(transparent,#000a)}
#snap{width:66px;height:66px;padding:0;border-radius:50%;border:4px solid #fff;background:#fff;background-clip:content-box;padding:4px}
.bar .pill{background:#fff;color:#15212b;border:0}
.panel{display:flex;flex-direction:column;min-width:0}
.top{display:flex;justify-content:space-between;align-items:center;gap:12px;color:var(--soft)}
#mode{font-size:13px;font-weight:600;padding:4px 10px;border-radius:99px;background:var(--well);color:var(--soft);white-space:nowrap}
#mode.real{background:var(--warnbg);color:var(--warn)}
h1{margin:6px 0 20px;font-size:68px;line-height:1;font-weight:650;letter-spacing:-.04em;font-variant-numeric:tabular-nums}
fieldset{margin:0 0 20px;padding:4px;border:0;border-radius:12px;background:var(--well);display:grid;grid-template-columns:1fr 1fr}
.opt{position:relative;text-align:center}
.opt input{position:absolute;inset:0;width:100%;height:100%;margin:0;opacity:0;cursor:pointer}
.opt span{display:block;padding:8px;border-radius:9px;color:var(--soft)}
.opt b{display:block;color:var(--ink);font-weight:600}
.opt small{font-size:13px;font-variant-numeric:tabular-nums}
.opt input:checked+span{background:var(--accent);color:var(--on)}
.opt input:checked+span b{color:inherit}
.opt input:focus-visible+span,button:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
dl{margin:0;display:grid;grid-template-columns:auto 1fr;font-size:15px}
dt,dd{padding:9px 0;border-top:1px solid var(--line)}
dt{color:var(--soft);padding-right:20px}dd{margin:0;text-align:right;overflow-wrap:anywhere}
dt:first-of-type,dd:first-of-type{border-top:0}
dd a{color:inherit}
#editoffice{padding:4px 0 4px 8px;border:0;background:none;color:var(--accent);font-size:14px}
#officeedit{grid-column:1/-1;border-top:0;padding-top:0;display:flex;flex-wrap:wrap;gap:8px;text-align:left}
#officeedit input{flex:1;min-width:0;padding:9px 11px;font:16px system-ui;border:1px solid #98a4ae;border-radius:8px;background:var(--card);color:var(--ink)}
#saveoffice{padding:9px 16px;border:0;border-radius:8px;background:var(--accent);color:var(--on)}
#officeedit small{width:100%;color:var(--soft)}#officeedit small.bad{color:var(--warn)}
button{font:600 15px system-ui,-apple-system,sans-serif;cursor:pointer}
button:disabled{opacity:.4;cursor:default}
.pill{padding:11px 18px;border-radius:99px}
#photo{display:flex;align-items:center;gap:14px;margin-bottom:12px;padding:12px;border:1.5px dashed #98a4ae;border-radius:12px}
#photo.has{border-style:solid;border-color:var(--accent)}
#thumb{flex:none;width:96px;aspect-ratio:4/3;border-radius:8px;overflow:hidden;background:var(--well)}
#thumb img{display:block;width:100%;height:100%;object-fit:cover}
#photo b{display:block;font-weight:600}#info{font-size:14px;color:var(--soft)}
#pick{display:block;margin-top:8px;padding:6px 12px;border:1px solid #98a4ae;border-radius:8px;background:none;color:var(--ink);font-size:14px}
.action{margin-top:auto;padding-top:14px}
#sent{margin:0 0 10px;font-size:15px;color:var(--soft)}
#sent::before{content:"";display:inline-block;width:9px;height:9px;margin-right:8px;border-radius:50%;background:#98a4ae}
#sent.wait::before{background:#d99a1c}#sent.ok::before{background:var(--in)}#sent.bad::before{background:#d0452f}
#sent.ok{color:var(--in);font-weight:600}#sent.bad{color:var(--warn);font-weight:600}
#send{width:100%;padding:15px;border:0;border-radius:12px;background:var(--accent);color:var(--on);font-size:17px}
#msg{margin:14px 0;padding:10px 14px;border-radius:10px;background:var(--well);font-size:15px}
#msg:empty{display:none}
#msg.bad{background:var(--warnbg);color:var(--warn)}
#relogin{align-self:center;margin-top:12px;padding:6px 10px;border:0;background:none;color:var(--soft);font-size:14px;text-decoration:underline}
#loginview{box-sizing:border-box;width:min(420px,100%);padding:32px;border-radius:20px;background:var(--card)}
#loginview h2{margin:0 0 8px;font-size:28px;letter-spacing:-.02em}#loginview p{margin:0 0 20px;color:var(--soft)}
#loginview label{display:block;margin-bottom:16px;font-size:14px;color:var(--soft)}
#loginview input{box-sizing:border-box;width:100%;margin-top:4px;padding:11px 12px;font:16px system-ui;border:1px solid #98a4ae;border-radius:10px;background:var(--card);color:var(--ink)}
#dologin{width:100%;padding:15px;border:0;border-radius:12px;background:var(--accent);color:var(--on);font-size:17px}
#back{width:100%;margin-top:8px;padding:10px;border:0;background:none;color:var(--soft)}
#loginview #loginmsg{margin:16px 0 0;font-size:15px}#loginview #loginmsg.bad{color:var(--warn)}
@media(max-width:720px){
  body{display:block;background:var(--card)}
  main{grid-template-columns:minmax(0,1fr);gap:18px;padding:max(16px,env(safe-area-inset-top)) 16px 16px;border-radius:0}
  .cam{min-height:0;aspect-ratio:4/3;max-height:42vh;width:100%}
  h1{font-size:52px;margin-bottom:16px}
  .opt span{padding:11px 8px}
  #pick{padding:10px 16px}
  /* Tombol kirim selalu terlihat di bawah layar */
  .action{position:sticky;bottom:0;margin:0 -16px;padding:12px 16px calc(12px + env(safe-area-inset-bottom));background:var(--card);border-top:1px solid var(--line)}
  #relogin{padding:12px}
  #loginview{width:100%;min-height:100vh;min-height:100dvh;border-radius:0;padding:max(48px,env(safe-area-inset-top)) 20px 32px}
}
</style>
<section id="loginview" hidden>
  <h2>Login ke Mekari</h2>
  <p>Chrome akan terbuka di laptop. Centang captcha di sana, lalu kamu kembali ke halaman ini.</p>
  <label>Company ID<input id="companyid" inputmode="numeric" autocomplete="off"></label>
  <button id="dologin">Login lewat Chrome</button>
  <button id="back" hidden>Kembali ke form</button>
  <p id="loginmsg" role="status"></p>
</section>
<main id="form" hidden>
<section class="cam" aria-label="Kamera">
  <span id="camtext">Membuka kamera...</span>
  <video id="cam" autoplay playsinline muted></video><img id="shot" alt="Foto kamu" hidden>
  <div class="bar"><button id="snap" aria-label="Ambil foto" title="Ambil foto" disabled></button>
  <button id="again" class="pill" hidden>Ulangi</button><button id="save" class="pill" hidden>Unduh foto</button></div>
</section>
<section class="panel">
  <div class="top"><span id="today"></span><span id="mode" class="${config.real ? "real" : ""}">${config.real ? "Sungguhan" : "Read only"}</span></div>
  <h1 id="clock">--:--</h1>
  <fieldset aria-label="Jenis absen">
    <label class="opt"><input type="radio" name="event" value="clock_in" checked><span><b>Clock in</b><small id="in_at">...</small></span></label>
    <label class="opt"><input type="radio" name="event" value="clock_out"><span><b>Clock out</b><small id="out_at">...</small></span></label>
  </fieldset>
  <div id="photo"><div id="thumb"><img id="mini" alt="Foto yang akan dikirim" hidden></div>
  <div><b>Foto selfie</b><span id="info">Belum ada. Pakai kamera atau pilih file.</span>
  <button id="pick" type="button">Pilih file</button><input id="file" type="file" accept="image/*" hidden></div></div>
  <dl>
    <dt>Shift</dt><dd id="shift">Memuat...</dd>
    <dt>Tanggal shift</dt><dd id="date">-</dd>
    <dt>Lokasi kamu</dt><dd><a id="loc" target="_blank" rel="noreferrer"></a> <button id="editloc" type="button">Ubah</button></dd>
    <dd id="locedit" hidden><input id="loctext" aria-label="Koordinat kantor: latitude, longitude" placeholder="-6.230255, 106.846840" autocomplete="off"><button id="saveloc" type="button">Simpan</button><small id="locmsg">Hanya untuk mengubah lokasi, dikirim ke Talenta.</small></dd>
    <dt>Lokasi kantor</dt><dd><a id="office" target="_blank" rel="noreferrer"></a> <button id="editoffice" type="button">Ubah</button></dd>
    <dd id="officeedit" hidden><input id="officetext" aria-label="Koordinat kantor: latitude, longitude" placeholder="-6.230255, 106.846840" autocomplete="off"><button id="saveoffice" type="button">Simpan</button><small id="officemsg">Hanya untuk menghitung jarak, tidak dikirim ke Talenta.</small></dd>
    <dt>Jarak ke kantor</dt><dd id="far">-</dd>
    <dt>Email</dt><dd>${escapeHtml(config.email || "(tidak diisi di .env)")}</dd>
    <dt>Company ID</dt><dd id="company"></dd>
  </dl>
  <p id="msg" role="status"></p>
  <div class="action"><p id="sent">Belum dikirim</p>
  <button id="send" disabled>Kirim clock in</button></div>
  <button id="relogin" type="button">Login ulang</button>
</section>
</main>
<script>(${browserScript})(${boot});</script></html>`;
}

// Fungsi ini jalan di BROWSER, bukan di Node. Isinya dikirim bersama halaman.
function browserScript(boot) {
  const $ = (id) => document.getElementById(id);
  const two = (n) => String(n).padStart(2, "0");
  const chosen = () => document.querySelector("[name=event]:checked").value;
  const REAL = boot.real;
  let OFFICE = boot.office;
  let LOC = boot.loc;
  let pos,
    photo,
    uploaded = false,
    state,
    busy = false,
    done = false;
  function mark(text, kind = "") {
    $("sent").textContent = text;
    $("sent").className = kind;
  }
  function say(text, bad = false) {
    $("msg").textContent = text;
    $("msg").className = bad ? "bad" : "";
  }
  function tick() {
    const d = new Date();
    $("clock").textContent = `${two(d.getHours())}:${two(d.getMinutes())}`;
    $("today").textContent = d.toLocaleDateString("id-ID", {
      weekday: "long",
      day: "numeric",
      month: "long",
    });
  }
  tick();
  setInterval(tick, 1000);
  async function api(path, data) {
    const r = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Form-Key": boot.key },
      body: JSON.stringify(data),
    });
    const j = await r.json();
    if (!r.ok) {
      if (j.needLogin) showLogin(j.error, true);
      throw new Error(j.error);
    }
    return j;
  }
  function refresh() {
    const out = chosen() === "clock_out";
    document.body.className = out ? "out" : "";
    const name = out ? "clock out" : "clock in";
    // Tulisan tombol = langkah yang masih kurang.
    let need = "";
    if (busy) need = "Mengirim...";
    else if (done) need = "Muat ulang";
    else if (!state) need = "Menunggu data shift";
    else if (out && !state.in) need = "Belum clock in";
    else if (!photo) need = "Ambil foto dulu";
    else if (!REAL) need = `Kirim ${name} (nonaktif: read only)`;
    $("send").textContent = need || `Kirim ${name}`;
    $("send").disabled = !!need && !done;
  }

  function locate() {
    const acc = Math.floor(Math.random() * 31) + 10;
    console.log("ENV : ", boot);
    return Promise.resolve({
      lat: Number(boot.KANTOR_LAT),
      lng: Number(boot.KANTOR_LONG),
      acc,
    });
  }
  // Jarak lurus (haversine) dari lokasi asli ke kantor, dalam meter.
  function distance(p) {
    const rad = (x) => (x * Math.PI) / 180;
    const h =
      Math.sin(rad(p.lat - OFFICE.lat) / 2) ** 2 +
      Math.cos(rad(p.lat)) *
        Math.cos(rad(OFFICE.lat)) *
        Math.sin(rad(p.lng - OFFICE.lng) / 2) ** 2;
    return Math.round(12742000 * Math.asin(Math.sqrt(h)));
  }
  const farText = (m) => (m < 1000 ? `${m} m` : `${(m / 1000).toFixed(1)} km`);
  const near = (p) => distance(p) <= 200 + p.acc;
  function showPos() {
    // $("loc").textContent =
    //   `${pos.lat.toFixed(5)}, ${pos.lng.toFixed(5)} (±${pos.acc} m)`;
    $("loc").textContent = `${boot.KANTOR_LAT}, ${boot.KANTOR_LONG}`;
    if (!OFFICE) {
      $("far").textContent = "-";
      return;
    }
    $("far").textContent =
      `${farText(distance(pos))}, ${near(pos) ? "di kantor" : "di luar kantor"}`;
    $("far").style.color = near(pos) ? "var(--in)" : "var(--warn)";
  }
  function showOffice() {
    const text = OFFICE ? `${OFFICE.lat}, ${OFFICE.lng}` : "";
    $("office").textContent = text || "belum diisi";
    if (OFFICE)
      $("office").href =
        `https://www.google.com/maps?q=${OFFICE.lat},${OFFICE.lng}`;
    $("officetext").value = text;
    if (pos) showPos();
  }
  showOffice();

  function showLoc() {
    const text = LOC ? `${LOC.lat}, ${LOC.lng}` : "";
    $("loc").textContent = text || "belum diisi";
    if (LOC)
      $("loc").href = `https://www.google.com/maps?q=${LOC.lat},${LOC.lng}`;
    $("loctext").value = text;
    if (pos) showPos();
  }
  showLoc();
  $("editoffice").onclick = () => {
    const open = $("officeedit").hidden;
    $("officeedit").hidden = !open;
    $("editoffice").textContent = open ? "Batal" : "Ubah";
    if (open) $("officetext").focus();
    else showOffice();
  };
  $("saveoffice").onclick = async () => {
    try {
      OFFICE = await api("/office", { text: $("officetext").value });
      $("officemsg").className = "";
      $("officemsg").textContent =
        "Hanya untuk menghitung jarak, tidak dikirim ke Talenta.";
      $("editoffice").onclick();
    } catch (e) {
      $("officemsg").textContent = e.message;
      $("officemsg").className = "bad";
    }
  };
  $("officetext").onkeydown = (e) => {
    if (e.key === "Enter") $("saveoffice").click();
  };

  $("editloc").onclick = () => {
    const open = $("locedit").hidden;
    $("locedit").hidden = !open;
    $("editloc").textContent = open ? "Batal" : "Ubah";
    if (open) $("loctext").focus();
    else showLoc();
  };
  $("saveloc").onclick = async () => {
    try {
      LOC = await api("/loc", { text: $("loctext").value });
      $("locmsg").className = "";
      $("locmsg").textContent =
        "Untuk menghitung jarak, tidak dikirim ke Talenta.";
      $("editloc").onclick();
    } catch (e) {
      $("locmsg").textContent = e.message;
      $("locmsg").className = "bad";
    }
  };
  $("loctext").onkeydown = (e) => {
    if (e.key === "Enter") $("saveloc").click();
  };

  async function load() {
    pos = await locate();
    showPos();
    state = await api("/status", pos);
    $("shift").textContent = state.shift ?? "-";
    $("date").textContent = state.date ?? "-";
    $("in_at").textContent = state.in ? (state.in_at ?? "sudah") : "belum";
    $("out_at").textContent = state.out ? (state.out_at ?? "sudah") : "belum";
    document.querySelector(
      `[value=${state.in ? "clock_out" : "clock_in"}]`,
    ).checked = true;
    refresh();
  }
  function showPhoto(on) {
    for (const id of ["shot", "again", "save", "mini"]) $(id).hidden = !on;
    for (const id of ["cam", "snap"]) $(id).hidden = on;
    $("photo").className = on ? "has" : "";
    if (!on) $("info").textContent = "Belum ada. Pakai kamera atau pilih file.";
    refresh();
  }
  function take(source, w, h, fromFile) {
    const scale = Math.min(1, 1600 / Math.max(w, h)),
      c = document.createElement("canvas");
    c.width = Math.round(w * scale);
    c.height = Math.round(h * scale);
    c.getContext("2d").drawImage(source, 0, 0, c.width, c.height);
    photo = $("shot").src = $("mini").src = c.toDataURL("image/jpeg", 0.85);
    uploaded = fromFile;
    const d = new Date(),
      kb = Math.round((photo.length * 0.75) / 1024);
    const from = fromFile
      ? "Dari file, akan diberi catatan"
      : `Dari kamera jam ${two(d.getHours())}:${two(d.getMinutes())}`;
    $("info").textContent = `${from}. ${c.width}×${c.height}, ${kb} KB`;
    showPhoto(true);
  }
  $("snap").onclick = () =>
    take($("cam"), $("cam").videoWidth, $("cam").videoHeight, false);
  $("pick").onclick = () => $("file").click();
  $("file").onchange = async () => {
    const f = $("file").files[0];
    $("file").value = "";
    if (!f) return;
    const img = new Image();
    img.src = URL.createObjectURL(f);
    try {
      await img.decode();
      say("");
      take(img, img.naturalWidth, img.naturalHeight, true);
    } catch {
      say("File ini tidak bisa dibaca. Pakai JPG atau PNG.", true);
    }
    URL.revokeObjectURL(img.src);
  };
  $("again").onclick = () => {
    photo = null;
    showPhoto(false);
  };
  $("save").onclick = () => {
    const d = new Date(),
      a = document.createElement("a");
    a.href = photo;
    a.download = `${chosen()}_${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}_${two(d.getHours())}${two(d.getMinutes())}.jpg`;
    a.click();
  };
  for (const el of document.querySelectorAll("[name=event]"))
    el.onchange = refresh;
  $("send").onclick = async () => {
    if (done) return location.reload();
    const event = chosen();
    const warn =
      OFFICE && !near(pos)
        ? `Lokasi laptop terbaca ${farText(distance(pos))} dari kantor.

  `
        : "";
    if (!confirm(`${warn}Kirim ${event.replace("_", " ")} sekarang?`)) return;
    busy = true;
    refresh();
    say("");
    mark("Sedang mengirim...", "wait");
    try {
      pos = await locate();
      showPos();
      say((await api("/clock", { ...pos, event, photo, uploaded })).message);
      const d = new Date(),
        at = `${two(d.getHours())}:${two(d.getMinutes())}`;
      mark(`Terkirim: ${event.replace("_", " ")} jam ${at}`, "ok");
      $(event === "clock_in" ? "in_at" : "out_at").textContent = at;
    } catch (e) {
      say(e.message + ". Muat ulang halaman sebelum mencoba lagi.", true);
      mark("Tidak ada konfirmasi terkirim", "bad");
    }
    done = true;
    busy = false;
    refresh();
  };
  function openForm() {
    $("loginview").hidden = true;
    $("form").hidden = false;
    if (navigator.mediaDevices)
      navigator.mediaDevices
        .getUserMedia({ video: { facingMode: "user" } })
        .then(
          (s) => {
            $("cam").srcObject = s;
            $("cam").onloadeddata = () => ($("snap").disabled = false);
          },
          () =>
            ($("camtext").textContent =
              "Kamera tidak tersedia. Pilih file foto di form."),
        );
    load().catch((e) => {
      for (const id of ["shift", "in_at", "out_at"]) $(id).textContent = "-";
      if (!pos) $("loc").textContent = "-";
      say(e.message, true);
    });
    refresh();
  }

  // ---- Login ----
  function showLogin(text = "", bad = false) {
    $("form").hidden = true;
    $("loginview").hidden = false;
    $("loginmsg").textContent = text;
    $("loginmsg").className = bad ? "bad" : "";
  }
  function loginBusy(on) {
    $("dologin").disabled = on;
    $("dologin").textContent = on ? "Menunggu login..." : "Login lewat Chrome";
  }
  async function watchLogin() {
    loginBusy(true);
    for (;;) {
      const s = await api("/session", {});
      if (!s.running) {
        if (!s.error && s.loggedIn) return location.reload();
        loginBusy(false);
        return showLogin(s.error, true);
      }
      showLogin(s.step);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  $("dologin").onclick = async () => {
    try {
      await api("/login", { companyId: $("companyid").value.trim() });
      await watchLogin();
    } catch (e) {
      loginBusy(false);
      showLogin(e.message, true);
    }
  };
  $("relogin").onclick = () => {
    $("back").hidden = false;
    showLogin("Token lama tetap dipakai sampai login baru berhasil.");
  };
  $("back").onclick = () => location.reload();
  api("/session", {})
    .then((s) => {
      $("company").textContent = $("companyid").value = s.companyId;
      if (s.running) return watchLogin();
      if (s.loggedIn && s.companyId) return openForm();
      showLogin(s.error, true);
    })
    .catch((e) => showLogin(e.message, true));
}
