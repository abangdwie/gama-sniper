#!/bin/bash
# supervise.sh — keep the GAMA paper bot alive in mro0i0.
# Respawn loop (~2s); guard waits if the bot is already running.
# End-anchored pgrep patterns only (unanchored -f matches shells that
# merely mention the bot in their command line).
cd /home/agent/gama-paper-bot || exit 1
while true; do
  if ! pgrep -f "node paper-bot.mjs$" >/dev/null 2>&1; then
    setsid node paper-bot.mjs >> paper-bot.log 2>&1 < /dev/null &
  fi
  sleep 2
done
