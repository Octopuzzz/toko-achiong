#!/bin/sh
set -e
# Layar virtual -> VNC -> noVNC (supaya bisa dibuka dari browser laptop)
Xvfb :99 -screen 0 1200x850x24 -nolisten tcp >/dev/null 2>&1 &
export DISPLAY=:99
sleep 1
x11vnc -display :99 -forever -shared -nopw -localhost -quiet >/dev/null 2>&1 &
websockify --web /usr/share/novnc 6080 localhost:5900 >/dev/null 2>&1 &
sleep 1
echo ">> Buka: http://localhost:6080/vnc.html?autoconnect=true&resize=scale"
exec python -u login.py
