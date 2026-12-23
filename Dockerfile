FROM node:22-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
      chromium \
      fonts-liberation \
      novnc \
      openbox \
      socat \
      tini \
      tzdata \
      websockify \
      x11vnc \
      xvfb \
    && rm -rf /var/lib/apt/lists/*

RUN printf '%s\n' \
      '#!/bin/sh' \
      'exec /usr/bin/chromium --no-sandbox --disable-dev-shm-usage --no-first-run --no-default-browser-check "$@"' \
      > /usr/local/bin/chromium-docker \
    && chmod +x /usr/local/bin/chromium-docker

RUN printf '%s\n' \
      '#!/bin/sh' \
      'set -e' \
      'rm -f /tmp/.X99-lock /tmp/.X11-unix/X99' \
      'Xvfb :99 -screen 0 1280x900x24 -nolisten tcp -ac >/dev/null 2>&1 &' \
      'export DISPLAY=:99' \
      'i=0' \
      'while [ ! -S /tmp/.X11-unix/X99 ] && [ "$i" -lt 30 ]; do i=$((i + 1)); sleep 0.1; done' \
      'openbox >/dev/null 2>&1 &' \
      'x11vnc -display :99 -forever -shared -nopw -localhost -quiet >/dev/null 2>&1 &' \
      'websockify --web /usr/share/novnc 6080 127.0.0.1:5900 >/dev/null 2>&1 &' \
      'for ip in $(hostname -I 2>/dev/null); do' \
      '  case "$ip" in' \
      '    *.*.*.*) socat "TCP-LISTEN:8080,bind=${ip},fork,reuseaddr" TCP:127.0.0.1:8080 >/dev/null 2>&1 & ;;' \
      '  esac' \
      'done' \
      'echo ">> Form absen: http://localhost:8080"' \
      'echo ">> Layar Chrome (captcha login): http://localhost:6080/vnc.html?autoconnect=true&resize=scale"' \
      'exec node /app/absen.mjs' \
      > /usr/local/bin/docker-entrypoint.sh \
    && chmod +x /usr/local/bin/docker-entrypoint.sh

WORKDIR /app

RUN npm install --prefix . --cache /tmp/npm-cache --no-save --no-package-lock --no-audit --no-fund --loglevel=error \
      dotenv@16 playwright-core@1 \
    && rm -rf /tmp/npm-cache

COPY --chown=node:node absen.mjs ./
RUN mkdir -p /app/data && chown -R node:node /app

ENV CHROME_BIN=/usr/local/bin/chromium-docker \
    BROWSER=/bin/true \
    DISPLAY=:99 \
    TZ=Asia/Jakarta

USER node
EXPOSE 8080 6080
ENTRYPOINT ["tini", "--", "/usr/local/bin/docker-entrypoint.sh"]
