"""Ambil access token Mekari untuk akun sendiri. Captcha dicentang KAMU.

Alur OAuth2 PKCE: buka halaman login -> dapat "code" -> tukar jadi token.
"""
import base64
import hashlib
import json
import os
import secrets
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import parse_qs, urlencode, urlparse

try:
    from dotenv import load_dotenv
    load_dotenv()  # baca .env otomatis kalau jalan tanpa Docker
except ImportError:
    pass
from selenium import webdriver
from selenium.common.exceptions import (
    ElementNotInteractableException,
    NoSuchElementException,
    StaleElementReferenceException,
)
from selenium.webdriver.chrome.service import Service
from selenium.webdriver.common.by import By

AUTH_URL = os.getenv("AUTH_URL", "https://account.mekari.com/auth")
TOKEN_URL = os.getenv("TOKEN_URL", "https://api.mekari.com/oauth2/token")
REDIRECT_URI = os.getenv(
    "REDIRECT_URI", "https://api.mekari.com/mobile-platform-oauth2-redirection")
CLIENT_ID = os.getenv("CLIENT_ID", "QOA8dzKDsDAO3a08")  # dari repo talenta-js
EMAIL = os.getenv("EMAIL", "")
PASSWORD = os.getenv("PASSWORD", "")
WAIT_SECONDS = int(os.getenv("WAIT_SECONDS", "300"))
TOKEN_FILE = Path(os.getenv("TOKEN_FILE", "data/token.json"))

EMAIL_INPUT = (By.NAME, "user[email]")
PASSWORD_INPUT = (By.NAME, "user[password]")
SUBMIT = (By.CSS_SELECTOR, "button[type=submit], input[type=submit]")
CAPTCHA = (By.NAME, "g-recaptcha-response")


def make_pkce():
    """verifier disimpan sendiri, yang dikirim saat login cuma hash-nya."""
    verifier = secrets.token_urlsafe(64)
    digest = hashlib.sha256(verifier.encode()).digest()
    return verifier, base64.urlsafe_b64encode(digest).rstrip(b"=").decode()


def open_browser():
    options = webdriver.ChromeOptions()
    options.add_argument("--window-size=1200,850")
    if os.getenv("IN_DOCKER"):
        options.add_argument("--no-sandbox")  # sandbox Chromium butuh izin ekstra di Docker
        options.add_argument("--disable-dev-shm-usage")
    if os.getenv("CHROME_BIN"):
        options.binary_location = os.environ["CHROME_BIN"]
    service = Service(os.getenv("CHROMEDRIVER") or None)
    return webdriver.Chrome(options=options, service=service)


def wait_for_code(driver):
    """Isi form, tunggu kamu mencentang captcha, sampai redirect membawa code."""
    filled = False
    sent = ""  # token captcha yang sudah dikirim, supaya tidak klik dobel
    deadline = time.time() + WAIT_SECONDS
    while time.time() < deadline:
        url = driver.current_url
        if url.startswith(REDIRECT_URI):
            code = parse_qs(urlparse(url).query).get("code")
            if not code:
                sys.exit("GAGAL: sampai di redirect tapi tidak ada code")
            return code[0]
        try:
            if not filled and driver.find_elements(*EMAIL_INPUT):
                if EMAIL:
                    driver.find_element(*EMAIL_INPUT).send_keys(EMAIL)
                if PASSWORD:
                    driver.find_element(*PASSWORD_INPUT).send_keys(PASSWORD)
                filled = True
                print(">> Centang captcha di jendela Chromium.", flush=True)

            answers = [e.get_property("value") for e in driver.find_elements(*CAPTCHA)]
            answer = next((a for a in answers if a), "")
            # Tanpa EMAIL/PASSWORD di .env, kamu ketik dan tekan login sendiri.
            if answer and answer != sent and EMAIL and PASSWORD:
                button = driver.find_element(*SUBMIT)
                if button.is_enabled():
                    button.click()
                    sent = answer
                    print(">> Captcha selesai, menekan login...", flush=True)
        except (StaleElementReferenceException, NoSuchElementException,
                ElementNotInteractableException):
            pass  # halaman sedang berpindah, coba lagi
        time.sleep(0.5)
    sys.exit(f"GAGAL: login belum selesai dalam {WAIT_SECONDS} detik")


def exchange(code, verifier):
    body = json.dumps({
        "client_id": CLIENT_ID,
        "code": code,
        "code_verifier": verifier,
        "grant_type": "authorization_code",
    }).encode()
    request = urllib.request.Request(
        TOKEN_URL, body, {"Content-Type": "application/json", "User-Agent": "okhttp/4.12.0"})
    try:
        with urllib.request.urlopen(request, timeout=30) as res:
            return json.load(res)
    except urllib.error.HTTPError as error:
        sys.exit(f"GAGAL: tukar token ditolak (HTTP {error.code})")


def save(token):
    fd = os.open(TOKEN_FILE, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump({**token, "obtained_at": int(time.time())}, f, indent=2)


def main():
    # Pastikan folder bisa ditulis SEBELUM kamu capek-capek login.
    TOKEN_FILE.parent.mkdir(parents=True, exist_ok=True)
    if not os.access(TOKEN_FILE.parent, os.W_OK):
        sys.exit(f"GAGAL: folder {TOKEN_FILE.parent} tidak bisa ditulis")

    verifier, challenge = make_pkce()
    driver = open_browser()
    try:
        driver.get(AUTH_URL + "?" + urlencode({
            "client_id": CLIENT_ID,
            "scope": "sso:profile",
            "response_type": "code",
            "redirect_uri": REDIRECT_URI,
            "code_challenge": challenge,
            "code_challenge_method": "s256",
        }))
        code = wait_for_code(driver)
    finally:
        driver.quit()

    token = exchange(code, verifier)
    if not token.get("access_token"):
        sys.exit("GAGAL: balasan tidak berisi access_token")
    save(token)
    days = token.get("expires_in", 0) / 86400
    print(f">> Berhasil! Token {token['access_token'][:6]}... berlaku {days:.1f} hari")
    print(f">> Disimpan di {TOKEN_FILE}")


if __name__ == "__main__":
    main()
