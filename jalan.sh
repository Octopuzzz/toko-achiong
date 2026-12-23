#!/bin/sh
# Satu perintah untuk semuanya: sh jalan.sh
set -e
cd "$(dirname "$0")"

if [ ! -f .env ]; then
  cp .env.example .env
  chmod 600 .env
fi
if ! grep -Eq '^COMPANY_ID=.*[0-9]' .env; then
  printf 'Company ID Talenta (angka): '
  read -r id
  case "$id" in ''|*[!0-9]*) echo "Harus angka."; exit 1;; esac
  grep -v '^COMPANY_ID=' .env > .env.tmp || true
  printf '\nCOMPANY_ID=%s\n' "$id" >> .env.tmp
  cat .env.tmp > .env
  rm .env.tmp
fi

# Lokasi kantor, untuk menghitung jarak di form. Ubah nilainya di .env.
grep -q '^KANTOR_LAT=' .env || printf '\nKANTOR_LAT=-6.230255\nKANTOR_LONG=106.846840\n' >> .env

[ -x venv/bin/python ] || python3 -m venv venv
venv/bin/python -m pip install -q --disable-pip-version-check -r requirements.txt
exec venv/bin/python -u absen.py
