#!/bin/bash
# Keep supervise.sh alive (it respawns live-bot.mjs ~2s after any exit).
# VM restarts wipe processes; cron runs this every 5 min.
# Do NOT restart the bot directly here — that is the supervisor's job.
cd /home/hatch/workspace/gama-sniper || exit 1
if pgrep -f "supervise.sh$" >/dev/null 2>&1; then
  exit 0
fi
setsid nohup ./supervise.sh < /dev/null >> supervisor.log 2>&1 &
