FROM python:3.12-slim-bookworm

RUN apt-get update && apt-get install -y --no-install-recommends \
      chromium chromium-driver xvfb x11vnc novnc websockify fonts-liberation \
    && rm -rf /var/lib/apt/lists/*
RUN pip install --no-cache-dir "selenium>=4.20,<5"

RUN useradd --create-home --uid 1000 app
WORKDIR /app
COPY login.py entrypoint.sh ./

ENV IN_DOCKER=1 CHROME_BIN=/usr/bin/chromium CHROMEDRIVER=/usr/bin/chromedriver
USER app
EXPOSE 6080
ENTRYPOINT ["sh", "/app/entrypoint.sh"]
