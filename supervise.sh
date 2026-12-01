#!/bin/bash
# Supervisor loop for live-bot.mjs — respawns the bot ~2s after any exit.
# Started once via setsid from a foreground exec (never from a backgrounded
# exec session — that is what killed PID 2179 on 1 Dec 2026).
# watchdog.sh keeps THIS script alive; this script keeps the bot alive.
# If the bot is already running (e.g. started by watchdog.sh before the
# supervisor existed), wait for it to exit instead of starting a second one.
cd /home/hatch/workspace/gama-sniper || exit 1
while true; do
  # Anchor the match to the END of the command line: plain `pgrep -f
  # "node live-bot.mjs"` also matches any shell whose command merely
  # MENTIONS the bot (e.g. a lingering exec shell running a pgrep check),
  # which made the supervisor think the bot was alive forever and never
  # respawn it (proven by the 11:01 kill test — no respawn in 12 s).
  if pgrep -f "node live-bot.mjs$" >/dev/null 2>&1; then
    sleep 5
    continue
  fi
  /usr/bin/node live-bot.mjs >> live-bot.log 2>&1
  echo "$(date -u +%FT%TZ) supervisor: live-bot.mjs exited ($?), respawn in 2s" >> live-bot.log
  sleep 2
done
