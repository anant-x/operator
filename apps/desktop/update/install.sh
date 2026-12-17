#!/bin/sh
# Operator's installer and watchdog. The running app copies this script out of its bundle and
# starts it, then quits. It replaces the bundle, starts the new version and waits for that
# version's health checks. If they fail, or never report, it restores the previous bundle (and
# the database backup if the new version left a schema the old one cannot open) and starts the
# previous version again. It runs from outside the bundle, so a new version that cannot start at
# all is still rolled back.
#
# Settings come from the environment:
#   OPU_TXN            transaction directory (status, reason, install.log, app.pids, decided/)
#   OPU_APP            the installed bundle (…/Operator.app)
#   OPU_STAGED         the verified new bundle
#   OPU_ROLLBACK       copy of the installed bundle taken before the update
#   OPU_DAEMON_DIR     operatord's directory
#   OPU_DB             the database
#   OPU_DB_BACKUP      the database backup taken after the old core stopped (may be empty)
#   OPU_WAIT_PIDS      processes that must exit before the swap (comma separated)
#   OPU_HEALTH_TIMEOUT seconds the new version has to report healthy
#   OPU_NEW_BUILD      build being installed (recorded as bad when rolled back)
#   OPU_BAD_FILE       file listing bad builds
#   OPU_LAUNCH         command that starts the app (default on macOS: open "$OPU_APP", as Finder
#                      does; see open_app)
#   OPU_MODE           "install" (default) or "rollback": only restore the previous version (used
#                      when the new version failed its checks and the first installer is gone,
#                      for example after a restart of the Mac in the middle of an update)
set -u

log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >> "$OPU_TXN/install.log"; }
status() {
  printf '%s\n' "$1" > "$OPU_TXN/status.tmp" && mv -f "$OPU_TXN/status.tmp" "$OPU_TXN/status"
  if [ -n "${2:-}" ]; then printf '%s\n' "$2" > "$OPU_TXN/reason"; fi
  log "status $1${2:+: $2}"
}
copy() { if [ "$(uname)" = Darwin ]; then /usr/bin/ditto "$1" "$2"; else cp -pR "$1" "$2"; fi; }
# Opens the installed app as Finder does: without -n, so a copy that is already running is brought
# forward instead of a second one starting. When LaunchServices refuses (-600 and similar: its
# record of the bundle is stale after the swap), the bundle is registered again and opened once
# more; as a last resort its executable is started directly.
# (OPU_OPEN, OPU_LSREGISTER and OPU_PLATFORM stand in for the system's in tests.)
open_app() {
  open_bin=${OPU_OPEN:-/usr/bin/open}
  lsregister=${OPU_LSREGISTER:-/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister}
  if out=$("$open_bin" "$OPU_APP" 2>&1); then log "opened $OPU_APP"; return 0; fi
  log "open failed: $out; registering the app with LaunchServices again"
  "$lsregister" -f "$OPU_APP" >> "$OPU_TXN/app.log" 2>&1
  if out=$("$open_bin" "$OPU_APP" 2>&1); then log "opened after registering"; return 0; fi
  log "open failed again: $out; starting the executable directly"
  ("$OPU_APP/Contents/MacOS/Operator" >> "$OPU_TXN/app.log" 2>&1 &)
}
launch() {
  if [ -n "${OPU_LAUNCH:-}" ]; then (sh -c "$OPU_LAUNCH" >> "$OPU_TXN/app.log" 2>&1 &)
  elif [ "${OPU_PLATFORM:-$(uname)}" = Darwin ]; then open_app
  fi
}
# Whoever creates decided/ first (this script on timeout, or the new app) settles the outcome.
decide() { mkdir "$OPU_TXN/decided" 2>/dev/null; }

dir=$(dirname "$OPU_APP"); base=$(basename "$OPU_APP")
new="$dir/.$base.new.$$"; old="$dir/.$base.old.$$"

# Puts $1 in place of the installed bundle. Leaves the installed bundle untouched on failure.
swap_in() {
  rm -rf "$new"
  copy "$1" "$new" || { rm -rf "$new"; return 1; }
  mv "$OPU_APP" "$old" || { rm -rf "$new"; return 1; }
  if ! mv "$new" "$OPU_APP"; then mv "$old" "$OPU_APP"; rm -rf "$new"; return 1; fi
  rm -rf "$old"
  if [ "$(uname)" = Darwin ]; then xattr -dr com.apple.quarantine "$OPU_APP" 2>/dev/null || true; fi
  return 0
}

# The processes to stop before a rollback: the ones the new version recorded, and any copy of the
# bundle's own executable still running (a version that hung before it could record itself).
app_pids() {
  cat "$OPU_TXN/app.pids" 2>/dev/null
  pgrep -f "$(printf '%s/Contents/MacOS/' "$OPU_APP" | sed 's/[][\\.*^$(){}+?|]/\\&/g')" 2>/dev/null
}

stop_pids() {
  pids=$(app_pids | sort -u)
  for pid in $pids; do kill -TERM "$pid" 2>/dev/null; done
  n=0
  while [ $n -lt 50 ]; do
    alive=0
    for pid in $pids; do kill -0 "$pid" 2>/dev/null && alive=1; done
    [ $alive -eq 0 ] && return 0
    n=$((n + 1)); sleep 0.2
  done
  for pid in $pids; do kill -KILL "$pid" 2>/dev/null; done
}

stop_daemon() {
  d="$OPU_APP/Contents/Helpers/operatord"
  [ -x "$d" ] || return 0
  "$d" stop --dir "$OPU_DAEMON_DIR" >/dev/null 2>&1
  n=0
  while "$d" status --dir "$OPU_DAEMON_DIR" >/dev/null 2>&1; do
    n=$((n + 1))
    if [ $n -gt 300 ]; then
      pid=$("$d" status --dir "$OPU_DAEMON_DIR" 2>/dev/null | sed -n 's/.*"pid":\([0-9][0-9]*\).*/\1/p')
      [ -n "$pid" ] && kill -KILL "$pid" 2>/dev/null
      sleep 1
      break
    fi
    sleep 0.1
  done
}

rollback() {
  status rolling_back "$1"
  stop_pids
  stop_daemon
  if ! swap_in "$OPU_ROLLBACK"; then
    status rollback_failed "$1 (restoring the previous version also failed; reinstall Operator)"
    exit 2
  fi
  # The previous core refuses a database from a newer schema (exit 3) or an unreadable one: put
  # back the copy taken just before the update.
  "$OPU_APP/Contents/Helpers/operatord" schema --db "$OPU_DB" >/dev/null 2>&1
  rc=$?
  if [ $rc -ne 0 ] && [ -n "${OPU_DB_BACKUP:-}" ] && [ -f "$OPU_DB_BACKUP" ]; then
    rm -f "$OPU_DB-wal" "$OPU_DB-shm"
    if cp "$OPU_DB_BACKUP" "$OPU_DB.restore.$$" && mv -f "$OPU_DB.restore.$$" "$OPU_DB"; then
      chmod 600 "$OPU_DB" 2>/dev/null
      log "database restored from $OPU_DB_BACKUP"
      printf 'restored\n' > "$OPU_TXN/database"
    else
      log "database restore failed"
    fi
  fi
  if [ -n "${OPU_BAD_FILE:-}" ]; then printf '%s\n' "$OPU_NEW_BUILD" >> "$OPU_BAD_FILE"; fi
  status rolled_back "$1"
  launch
  exit 0
}

printf '%s\n' "$$" > "$OPU_TXN/installer.pid"

if [ "${OPU_MODE:-install}" = rollback ]; then
  log "rollback of build $OPU_NEW_BUILD in $OPU_APP"
  rollback "$(cat "$OPU_TXN/reason" 2>/dev/null)"
fi

log "install of build $OPU_NEW_BUILD into $OPU_APP"

# 1. Wait for the running app to quit.
for pid in $(printf '%s' "${OPU_WAIT_PIDS:-}" | tr ',' ' '); do
  n=0
  while kill -0 "$pid" 2>/dev/null; do
    n=$((n + 1))
    if [ $n -gt 900 ]; then status aborted "Operator did not quit, so the update was not installed."; exit 1; fi
    sleep 0.1
  done
done

# 2. Replace the bundle.
status installing
if ! swap_in "$OPU_STAGED"; then
  status aborted "Could not replace $OPU_APP; the installed version was kept."
  launch
  exit 1
fi
status launched
launch

# 3. Wait for the new version's health checks.
deadline=$(( $(date +%s) + ${OPU_HEALTH_TIMEOUT:-180} ))
reason=""
while :; do
  # The app archives the transaction once it is settled; nothing is left to watch.
  [ -d "$OPU_TXN" ] || exit 0
  s=$(cat "$OPU_TXN/status" 2>/dev/null)
  case "$s" in
    committed) log "committed"; exit 0 ;;
    failed) reason=$(cat "$OPU_TXN/reason" 2>/dev/null); break ;;
  esac
  if [ "$(date +%s)" -ge "$deadline" ]; then
    if decide; then
      reason="The new version did not pass its health checks within ${OPU_HEALTH_TIMEOUT:-180} seconds."
      status failed "$reason"
      break
    fi
    # The app settled it a moment ago; read what it decided.
  fi
  sleep 0.5
done

# 4. Roll back.
rollback "$reason"
