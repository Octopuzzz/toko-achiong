"""Form absen lokal: foto dari kamera atau file + lokasi asli laptop, kamu yang klik.

  sh jalan.sh        # siapkan semuanya, login kalau perlu, buka form

Bawaannya READ ONLY: data dan foto cuma ditampilkan, tidak ada yang dikirim.
Tombol kirim baru aktif kalau KIRIM_SUNGGUHAN=1 di .env.
"""
import base64
import html
import json
import os
import platform
import secrets
import threading
import time
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import requests
from dotenv import load_dotenv

load_dotenv()

API = os.getenv("API_BASE_URL", "https://api.mekari.com") + "/internal/talenta-mobile"
COMPANY_ID = os.getenv("COMPANY_ID", "").strip()
APP_VERSION = os.getenv("APP_VERSION", "2.127.0")
KANTOR_LAT = os.getenv("KANTOR_LAT", "-6.230258")
KANTOR_LNG = os.getenv("KANTOR_LNG", "106.846845")


def office():
    """Koordinat kantor dari .env, hanya untuk menghitung jarak."""
    try:
        lat, lng = float(os.environ["KANTOR_LAT"]), float(os.environ["KANTOR_LONG"])
    except (KeyError, ValueError):
        return None
    return {"lat": lat, "lng": lng} if abs(lat) <= 90 and abs(lng) <= 180 else None


REAL = os.getenv("KIRIM_SUNGGUHAN", "").strip() == "1"
TOKEN_FILE = Path(os.getenv("TOKEN_FILE", "data/token.json"))
DEVICE_FILE = TOKEN_FILE.with_name("device_id")
PORT = 8080
HOSTS = {f"localhost:{PORT}", f"127.0.0.1:{PORT}"}
FORM_KEY = secrets.token_urlsafe(24)  # supaya website lain tidak bisa mengirim ke form ini
SEND_LOCK = threading.Lock()


class UserError(Exception):
    """Pesan yang aman ditampilkan di halaman."""


def access_token():
    try:
        data = json.loads(TOKEN_FILE.read_text())
    except FileNotFoundError:
        raise UserError("Belum ada token. Tutup lalu jalankan ulang: sh jalan.sh")
    if time.time() > data["obtained_at"] + data.get("expires_in", 0) - 60:
        raise UserError("Token sudah habis. Tutup lalu jalankan ulang: sh jalan.sh")
    return data["access_token"]


def headers():
    # Identitas perangkat apa adanya: laptop ini, bukan pura-pura jadi HP.
    if not DEVICE_FILE.exists():
        DEVICE_FILE.write_text(secrets.token_hex(8))
    return {
        "Authorization": f"Bearer {access_token()}",
        "Accept": "application/json",
        "Accept-Language": "id-ID",
        "User-Agent": "okhttp/4.12.0",
        "X-Client-Id": "talenta",
        "X-Portal-Version": "2",
        "X-App-Version": APP_VERSION,
        "X-Device-Id": DEVICE_FILE.read_text().strip(),
        "X-Device-Model": platform.machine() or "laptop",
        "X-Os-Version": f"{platform.system()} {platform.release()}",
    }


def parse(res):
    if res.status_code == 401:
        TOKEN_FILE.unlink(missing_ok=True)  # supaya login ulang saat dijalankan lagi
        raise UserError("Token ditolak (401). Tutup lalu jalankan ulang: sh jalan.sh")
    try:
        body = res.json()
    except ValueError:
        raise UserError(f"Balasan Talenta bukan JSON (HTTP {res.status_code})")
    if not res.ok:
        raise UserError(f"Talenta menolak (HTTP {res.status_code}): {body.get('message', '')}")
    return body


def current_shift(lat, lng):
    if not COMPANY_ID:
        raise UserError("COMPANY_ID belum diisi di .env")
    body = parse(requests.get(
        f"{API}/v1/attendance/companies/{COMPANY_ID}/attendance_schedules/active",
        params={
            "device_time": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "latitude": lat, "longitude": lng, "show_multiple": "true",
        },
        headers={**headers(), "X-Tl-Legacy-Response": "true"}, timeout=30))
    data = body.get("data")
    if isinstance(data, list):
        data = data[0] if data else None
    if not data:
        raise UserError("Tidak ada shift aktif hari ini")
    return {
        "shift": data.get("current_shift_name"),
        "date": data.get("current_shift_date"),
        "office_hour_id": data.get("attendance_office_hour_setting_id")
                          or data.get("current_shift_id"),
        "in": bool(data.get("is_check_in")),
        "out": bool(data.get("is_check_out")),
        "in_at": data.get("actual_check_in"),
        "out_at": data.get("actual_check_out"),
    }


def submit(event, lat, lng, photo, uploaded):
    shift = current_shift(lat, lng)
    if event == "clock_in" and shift["in"]:
        raise UserError("Kamu sudah clock in hari ini")
    if event == "clock_out" and not shift["in"]:
        raise UserError("Belum clock in, jadi belum bisa clock out")
    if event == "clock_out" and shift["out"]:
        raise UserError("Kamu sudah clock out hari ini")
    if not shift["office_hour_id"] or not shift["date"]:
        raise UserError("Data shift tidak lengkap")
    if not REAL:
        raise UserError("Mode read only: absen tidak dikirim")

    office_hour = str(shift["office_hour_id"])
    try:
        body = parse(requests.post(
            f"{API}/v3/attendance/organisations/{COMPANY_ID}/attendance_clocks",
            headers={**headers(), "V3": "true"},
            data={
                # Foto dari file ditandai, supaya tidak dikira selfie langsung.
                "notes": "Foto diunggah dari file, bukan kamera langsung" if uploaded else "",
                "latitude": str(lat), "longitude": str(lng),
                "source": "mobileapp", "schedule_date": shift["date"],
                "attendance_clock_type": "attendance", "event_type": event,
                "attendance_office_hour_id": office_hour,
                "attendance_office_hour_setting_id": office_hour,
                "on_live_tracking": "false", "end_live_tracking": "false",
                "mixpanel[Entry point]": "Home",
            },
            files={"selfie_photo": ("selfie.jpg", photo, "image/jpeg")}, timeout=45))
    except requests.RequestException:
        raise UserError("Koneksi putus saat mengirim. Absen MUNGKIN sudah masuk: "
                        "cek di Talenta dulu sebelum mencoba lagi")
    if body.get("status") != 200:
        raise UserError(f"Absen ditolak: {body.get('message', 'tanpa keterangan')}")
    return f"{event.replace('_', ' ').capitalize()} berhasil dikirim untuk shift {shift['shift']}"


PAGE = """<!doctype html>
<html lang="id">
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" /><title>
    Absen
  </title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #e9edf0;
      --card: #fff;
      --ink: #15212b;
      --soft: #5a6875;
      --line: #dbe1e6;
      --well: #f1f4f6;
      --in: #0a6b4e;
      --out: #3b4cc0;
      --on: #fff;
      --warn: #9b2c1f;
      --warnbg: #fbe6e2;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #10171d;
        --card: #19232b;
        --ink: #e8eef2;
        --soft: #9aa9b5;
        --line: #2b3842;
        --well: #111a21;
        --in: #4fc79b;
        --out: #98a5ff;
        --on: #0d151b;
        --warn: #ffb4a6;
        --warnbg: #43211c;
      }
    }
    body {
      --accent: var(--in);
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      background: var(--bg);
      color: var(--ink);
      font:
        16px/1.45 system-ui,
        -apple-system,
        sans-serif;
    }
    body.out {
      --accent: var(--out);
    }
    main {
      box-sizing: border-box;
      width: min(920px, 100%);
      padding: 24px;
      display: grid;
      grid-template-columns: 1.15fr 1fr;
      gap: 28px;
      background: var(--card);
      border-radius: 20px;
    }
    [hidden] {
      display: none !important;
    }
    .cam {
      position: relative;
      min-height: 460px;
      border-radius: 14px;
      overflow: hidden;
      background: #0c1217;
      color: #c4d0d8;
      display: grid;
      place-items: center;
    }
    .cam video,
    .cam img {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      object-fit: cover;
    }
    .cam video {
      transform: scaleX(-1);
    }
    .bar {
      position: absolute;
      inset: auto 0 0;
      display: flex;
      justify-content: center;
      align-items: center;
      gap: 10px;
      padding: 40px 16px 18px;
      background: linear-gradient(transparent, #000a);
    }
    #snap {
      width: 66px;
      height: 66px;
      padding: 0;
      border-radius: 50%;
      border: 4px solid #fff;
      background: #fff;
      background-clip: content-box;
      padding: 4px;
    }
    .bar .pill {
      background: #fff;
      color: #15212b;
      border: 0;
    }
    .panel {
      display: flex;
      flex-direction: column;
      min-width: 0;
    }
    .top {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      color: var(--soft);
    }
    #mode {
      font-size: 13px;
      font-weight: 600;
      padding: 4px 10px;
      border-radius: 99px;
      background: var(--well);
      color: var(--soft);
      white-space: nowrap;
    }
    #mode.real {
      background: var(--warnbg);
      color: var(--warn);
    }
    h1 {
      margin: 6px 0 20px;
      font-size: 68px;
      line-height: 1;
      font-weight: 650;
      letter-spacing: -0.04em;
      font-variant-numeric: tabular-nums;
    }
    fieldset {
      margin: 0 0 20px;
      padding: 4px;
      border: 0;
      border-radius: 12px;
      background: var(--well);
      display: grid;
      grid-template-columns: 1fr 1fr;
    }
    .opt {
      position: relative;
      text-align: center;
    }
    .opt input {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      margin: 0;
      opacity: 0;
      cursor: pointer;
    }
    .opt span {
      display: block;
      padding: 8px;
      border-radius: 9px;
      color: var(--soft);
    }
    .opt b {
      display: block;
      color: var(--ink);
      font-weight: 600;
    }
    .opt small {
      font-size: 13px;
      font-variant-numeric: tabular-nums;
    }
    .opt input:checked + span {
      background: var(--accent);
      color: var(--on);
    }
    .opt input:checked + span b {
      color: inherit;
    }
    .opt input:focus-visible + span,
    button:focus-visible {
      outline: 3px solid var(--accent);
      outline-offset: 2px;
    }
    dl {
      margin: 0;
      display: grid;
      grid-template-columns: auto 1fr;
      font-size: 15px;
    }
    dt,
    dd {
      padding: 9px 0;
      border-top: 1px solid var(--line);
    }
    dt {
      color: var(--soft);
      padding-right: 20px;
    }
    dd {
      margin: 0;
      text-align: right;
      overflow-wrap: anywhere;
    }
    dt:first-of-type,
    dd:first-of-type {
      border-top: 0;
    }
    button {
      font:
        600 15px system-ui,
        -apple-system,
        sans-serif;
      cursor: pointer;
    }
    button:disabled {
      opacity: 0.4;
      cursor: default;
    }
    .pill {
      padding: 11px 18px;
      border-radius: 99px;
    }
    #photo {
      display: flex;
      align-items: center;
      gap: 14px;
      margin-bottom: 12px;
      padding: 12px;
      border: 1.5px dashed #98a4ae;
      border-radius: 12px;
    }
    #photo.has {
      border-style: solid;
      border-color: var(--accent);
    }
    #thumb {
      flex: none;
      width: 96px;
      aspect-ratio: 4/3;
      border-radius: 8px;
      overflow: hidden;
      background: var(--well);
    }
    #thumb img {
      display: block;
      width: 100%;
      height: 100%;
      object-fit: cover;
    }
    #photo b {
      display: block;
      font-weight: 600;
    }
    #info {
      font-size: 14px;
      color: var(--soft);
    }
    #pick {
      display: block;
      margin-top: 8px;
      padding: 6px 12px;
      border: 1px solid #98a4ae;
      border-radius: 8px;
      background: none;
      color: var(--ink);
      font-size: 14px;
    }
    #sent {
      margin: auto 0 10px;
      padding-top: 14px;
      font-size: 15px;
      color: var(--soft);
    }
    #sent::before {
      content: "";
      display: inline-block;
      width: 9px;
      height: 9px;
      margin-right: 8px;
      border-radius: 50%;
      background: #98a4ae;
    }
    #sent.wait::before {
      background: #d99a1c;
    }
    #sent.ok::before {
      background: var(--in);
    }
    #sent.bad::before {
      background: #d0452f;
    }
    #sent.ok {
      color: var(--in);
      font-weight: 600;
    }
    #sent.bad {
      color: var(--warn);
      font-weight: 600;
    }
    #send {
      padding: 15px;
      border: 0;
      border-radius: 12px;
      background: var(--accent);
      color: var(--on);
      font-size: 17px;
    }
    #msg {
      margin: 14px 0;
      padding: 10px 14px;
      border-radius: 10px;
      background: var(--well);
      font-size: 15px;
    }
    #msg:empty {
      display: none;
    }
    #msg.bad {
      background: var(--warnbg);
      color: var(--warn);
    }
    @media (max-width: 720px) {
      body {
        display: block;
        background: var(--card);
      }
      main {
        grid-template-columns: 1fr;
        padding: 16px;
        border-radius: 0;
        gap: 20px;
      }
      .cam {
        min-height: 0;
        aspect-ratio: 1;
      }
      h1 {
        font-size: 56px;
      }
    }
  </style>
  <main>
    <section class="cam" aria-label="Kamera">
      <span id="camtext">Membuka kamera...</span>
      <video id="cam" autoplay playsinline muted></video
      ><img id="shot" alt="Foto kamu" hidden />
      <div class="bar">
        <button
          id="snap"
          aria-label="Ambil foto"
          title="Ambil foto"
          disabled
        ></button>
        <button id="again" class="pill" hidden>Ulangi</button
        ><button id="save" class="pill" hidden>Unduh foto</button>
      </div>
    </section>
    <section class="panel">
      <div class="top">
        <span id="today"></span
        ><span id="mode" class="__CLASS__">__MODE__</span>
      </div>
      <h1 id="clock">--:--</h1>
      <fieldset aria-label="Jenis absen">
        <label class="opt"
          ><input type="radio" name="event" value="clock_in" checked /><span
            ><b>Clock in</b><small id="in_at">...</small></span
          ></label
        >
        <label class="opt"
          ><input type="radio" name="event" value="clock_out" /><span
            ><b>Clock out</b><small id="out_at">...</small></span
          ></label
        >
      </fieldset>
      <div id="photo">
        <div id="thumb">
          <img id="mini" alt="Foto yang akan dikirim" hidden />
        </div>
        <div>
          <b>Foto selfie</b
          ><span id="info">Belum ada. Pakai kamera atau pilih file.</span>
          <button id="pick" type="button">Pilih file</button
          ><input id="file" type="file" accept="image/*" hidden />
        </div>
      </div>
      <dl>
        <dt>Shift</dt>
        <dd id="shift">Memuat...</dd>
        <dt>Tanggal shift</dt>
        <dd id="date">-</dd>
        <dt>Lokasi</dt>
        <dd id="loc">Mencari...</dd>
        <dt class="far">Jarak ke kantor</dt>
        <dd class="far" id="far">-</dd>
        <dt>Email</dt>
        <dd>__EMAIL__</dd>
        <dt>Company ID</dt>
        <dd>__COMPANY__</dd>
      </dl>
      <p id="msg" role="status"></p>
      <p id="sent">Belum dikirim</p>
      <button id="send" disabled>Kirim clock in</button>
    </section>
  </main>
  <script>
    const $ = (id) => document.getElementById(id);
    const two = (n) => String(n).padStart(2, "0");
    const chosen = () => document.querySelector("[name=event]:checked").value;
    const REAL = __REAL__,
      OFFICE = __OFFICE__;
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
        headers: {
          "Content-Type": "application/json",
          "X-Form-Key": "__KEY__",
        },
        body: JSON.stringify(data),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error);
      return j;
    }
    function refresh() {
      const out = chosen() === "clock_out";
      document.body.className = out ? "out" : "";
      const name = out ? "clock out" : "clock in";
      // Tulisan tombol = langkah yang masih kurang.
      let need = "";
      if (busy) need = "Mengirim...";
      else if (done) need = "Muat ulang untuk absen lagi";
      else if (!state) need = "Menunggu data shift";
      else if (out ? state.out : state.in) need = `Sudah ${name} hari ini`;
      else if (out && !state.in) need = "Belum clock in";
      else if (!photo) need = "Ambil foto dulu";
      else if (!REAL) need = `Kirim ${name} (nonaktif: read only)`;
      $("send").textContent = need || `Kirim ${name}`;
      $("send").disabled = !!need;
    }
    function locate() {
        const lat = Number(KANTOR_LAT_PLACEHOLDER);
        const lng = Number(KANTOR_LNG_PLACEHOLDER);
        const acc = Math.floor(Math.random() * 31) + 10;

        if (![lat, lng, acc].every(Number.isFinite)) {
            throw new Error("Invalid GPS configuration");
        }

        return Promise.resolve({ lat, lng, acc });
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
    const farText = (m) =>
      m < 1000 ? `${m} m` : `${(m / 1000).toFixed(1)} km`;
    const near = (p) => distance(p) <= 200 + p.acc;
    function showPos() {
      $("loc").textContent =
        `${pos.lat.toFixed(5)}, ${pos.lng.toFixed(5)} (±${pos.acc} m)`;
      if (!OFFICE) return;
      $("far").textContent =
        `${farText(distance(pos))}, ${near(pos) ? "di kantor" : "di luar kantor"}`;
      $("far").style.color = near(pos) ? "var(--in)" : "var(--warn)";
    }
    if (!OFFICE)
      for (const el of document.querySelectorAll(".far")) el.hidden = true;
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
      if (!on)
        $("info").textContent = "Belum ada. Pakai kamera atau pilih file.";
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
      const event = chosen();
      const warn =
        OFFICE && !near(pos)
          ? `Lokasi laptop terbaca ${farText(distance(pos))} dari kantor.\n\n`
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
    navigator.mediaDevices.getUserMedia({ video: { facingMode: "user" } }).then(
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
  </script>
</html>
""" 

PAGE = (
    PAGE
    .replace("KANTOR_LAT_PLACEHOLDER", str(KANTOR_LAT))
    .replace("KANTOR_LNG_PLACEHOLDER", str(KANTOR_LNG))
)


class Handler(BaseHTTPRequestHandler):
    def reply(self, status, body, kind="application/json"):
        raw = body.encode() if isinstance(body, str) else json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", f"{kind}; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        if self.headers.get("Host") not in HOSTS or self.path != "/":
            return self.reply(404, {"error": "Tidak ditemukan"})
        page = (PAGE.replace("__KEY__", FORM_KEY)
                .replace("__REAL__", "true" if REAL else "false")
                .replace("__EMAIL__", html.escape(os.getenv("EMAIL") or "(tidak diisi di .env)"))
                .replace("__COMPANY__", html.escape(COMPANY_ID))
                .replace("__OFFICE__", json.dumps(office()))
                .replace("__CLASS__", "real" if REAL else "")
                .replace("__MODE__", "Sungguhan" if REAL else "Read only"))
        self.reply(200, page, "text/html")

    def do_POST(self):
        if self.headers.get("Host") not in HOSTS or not secrets.compare_digest(
                self.headers.get("X-Form-Key", "").encode(), FORM_KEY.encode()):
            return self.reply(403, {"error": "Ditolak. Muat ulang halaman."})
        try:
            size = int(self.headers.get("Content-Length", 0))
            if size > 10_000_000:
                raise UserError("Foto terlalu besar")
            data = json.loads(self.rfile.read(size))
            lat, lng = float(data["lat"]), float(data["lng"])
            if self.path == "/status":
                return self.reply(200, current_shift(lat, lng))
            if self.path == "/clock" and data.get("event") in ("clock_in", "clock_out"):
                photo = base64.b64decode(data["photo"].split(",", 1)[1])
                with SEND_LOCK:
                    return self.reply(200, {"message": submit(
                        data["event"], lat, lng, photo, data.get("uploaded") is not False)})
            self.reply(404, {"error": "Tidak ditemukan"})
        except UserError as error:
            self.reply(400, {"error": str(error)})
        except requests.RequestException:
            self.reply(502, {"error": "Tidak bisa terhubung ke Talenta"})
        except (KeyError, ValueError, IndexError, AttributeError, TypeError):
            self.reply(400, {"error": "Data form tidak lengkap"})

    def log_message(self, *args):
        pass


def ensure_login():
    try:
        access_token()
        print("Token masih berlaku, tidak perlu login.")
    except UserError:
        print("Perlu login dulu. Chrome akan terbuka, centang captcha-nya.")
        import login
        login.main()


if __name__ == "__main__":
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)  # cek port sebelum login
    ensure_login()
    print("Mode:", "SUNGGUHAN" if REAL else "read only (tidak mengirim)")
    print(f"Form: http://localhost:{PORT}  (Ctrl+C untuk berhenti)")
    webbrowser.open(f"http://localhost:{PORT}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nSelesai.")
