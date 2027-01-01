#!/system/bin/sh
# Review/1: deliberately isolated from both legacy in/*.sh and v2 queues.
MODDIR=${0%/*}
BASE=/data/user/0/io.github.ccch1mneyyy.dsh_app/files/runtime/rootfs/root/rootctl/review1
# Android may alias user 0 to /data/data. Resolve that OS prefix only.
case "$BASE" in
  /data/user/0/*)
    userdir=$(cd -P /data/user/0 && pwd -P) || exit 1
    BASE=$userdir/${BASE#/data/user/0/} ;;
esac
SH=/system/bin/sh
PATH=/system/bin:/system/xbin
export PATH
umask 077
cd "$MODDIR" || exit 1
MODDIR=$PWD
LOG=$MODDIR/bridge.log
PRIVATE=$MODDIR/.review
JOBS=$BASE/jobs
FIFO=$BASE/wake
LIMIT=8388608

# mksh marks exec-created descriptors close-on-exec. Duplicate onto stdin
# explicitly; never unlink this inode (even on a crash or during restart).
exec 9>>"$MODDIR/worker.lock" || exit 1
if command -v flock >/dev/null 2>&1; then
  flock -n 0 <&9 || exit 0
else
  locked=no
  for bb in /data/adb/ksu/bin/busybox /data/adb/magisk/busybox; do
    [ -x "$bb" ] || continue
    "$bb" flock -n 0 <&9 && locked=yes
    break
  done
  [ "$locked" = yes ] || exit 1
fi
mkdir -p "$PRIVATE" && chmod 700 "$PRIVATE" || exit 1
VERSION=$(sed -n 's/^version=//p' "$MODDIR/module.prop")
START=$(date +%s)
GEN=$START-$$
COUNT=0 FAIL=0 BUSY=- LAST=-
child= reader= tick=0

enabled() {
  [ -f "$MODDIR/dsh-root.sh" ] && [ ! -e "$MODDIR/disable" ] && [ ! -e "$MODDIR/remove" ]
}
log() {
  bytes=$(stat -c %s "$LOG" 2>/dev/null) || bytes=0
  if [ "$bytes" -ge 1048576 ]; then mv -f "$LOG" "$LOG.1" || return 1; fi
  printf '%s %s\n' "$(date +%s)" "$*" >> "$LOG"
}
# All destinations below are fixed basenames in the current directory.
# Set access and label BEFORE publishing. Never open an existing result for writing.
publish() {
  tmp=$(mktemp .bridge.XXXXXXXX) || return 1
  if cat > "$tmp" && chmod 644 "$tmp"; then
    chcon u:object_r:app_data_file:s0 "$tmp" 2>/dev/null || :
    if [ ! -d "$1" ] && mv -f "$tmp" "$1"; then return 0; fi
  fi
  rm -f "$tmp"
  return 1
}
at_base() {
  cd -P "$BASE" && [ "$PWD" = "$BASE" ] && [ ! -L jobs ]
}
heartbeat() {
  (at_base && printf '%s %s %s %s %s %s %s %s\n' review1 "$GEN" "$VERSION" "$(date +%s)" "$COUNT" "$FAIL" "$BUSY" "$LAST" | publish status)
}
# state is a single commit record. A missing code is never success.
state() {
  printf '%s %s %s %s\n' "$1" "$2" "$(date +%s)" "$GEN" | publish state
}
finish() {
  state "$1" "$2" || return 1
  log "$id $1 $2"
  rm -f ready command purpose approve deny cancel claimed
}
stop_group() {
  [ -n "$child" ] || return 0
  # Only the PID of our own setsid child is used; never read a PID from the queue.
  kill -TERM -- "-$child" 2>/dev/null || kill -TERM "$child" 2>/dev/null || :
  sleep 0.2
  kill -KILL -- "-$child" 2>/dev/null || :
  wait "$child" 2>/dev/null || :
  child=
}
stop_reader() {
  [ -n "$reader" ] || return 0
  kill "$reader" 2>/dev/null || :
  wait "$reader" 2>/dev/null || :
  reader=
}
cleanup() {
  trap - EXIT TERM INT HUP
  stop_group
  stop_reader
  rm -f "$PRIVATE/script" "$PRIVATE/pipe" "$PRIVATE/out" "$MODDIR/pid"
  if [ "$BUSY" != - ] && [ "$PWD" = "$JOBS/$BUSY" ] && [ -f state ] && [ ! -L state ]; then
    case "$(head -c 32 state 2>/dev/null)" in running*|waiting_approval*) finish interrupted - ;; esac
  fi
  (at_base && printf 'stopped %s %s %s %s %s\n' "$GEN" "$VERSION" "$(date +%s)" "$COUNT" "$FAIL" | publish status) 2>/dev/null || :
  log "stopped $GEN"
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
trap 'exit 129' HUP
printf '%s\n' "$$" > "$MODDIR/pid" || exit 1
log "started $GEN"
for tool in setsid sha256sum mkfifo mktemp stat head; do
  command -v "$tool" >/dev/null || { log "missing $tool"; exit 1; }
done

regular() { [ -f "$1" ] && [ ! -L "$1" ]; }
# Approval is bound to the exact private snapshot, never to an editable path.
# All clients require approval. The app UID itself remains a trusted principal.
review() {
  # A pre-existing decision is not approval of a newly claimed job.
  if [ -e approve ] || [ -L approve ]; then finish refused -; return; fi
  regular command && head -c 8193 command > "$PRIVATE/script" || { finish invalid -; return; }
  size=$(stat -c %s "$PRIVATE/script") || { finish invalid -; return; }
  if [ "$size" -eq 0 ] || [ "$size" -gt 8192 ]; then finish invalid -; return; fi
  digest=$(sha256sum "$PRIVATE/script") || { finish invalid -; return; }
  digest=${digest%% *}
  state waiting_approval "$digest" || return 1
  until_time=$((SECONDS+120))
  while enabled; do
    if [ -e cancel ]; then finish cancelled -; return; fi
    if [ -e deny ]; then finish refused -; return; fi
    if [ "$SECONDS" -ge "$until_time" ]; then finish approval_timeout -; return; fi
    if regular approve && [ "$(head -c 65 approve)" = "$digest" ]; then
      execute_job
      return
    fi
    pulse
    read -r -t 1 _ <&3 || :
  done
  finish interrupted -
}
pulse() {
  if [ "$SECONDS" -ge "$tick" ]; then heartbeat || exit 1; tick=$((SECONDS+15)); fi
}
execute_job() {
  # Reserve space for the private capture and its final copy. Never clear
  # unrelated files to make room, even when the filesystem is almost full.
  free=$(df -k . | awk 'END {print $4}')
  case "$free" in ''|*[!0-9]*) finish no_space -; return ;; esac
  if [ "$free" -lt 131072 ]; then finish no_space -; return; fi
  rm -f "$PRIVATE/pipe" "$PRIVATE/out"
  mkfifo "$PRIVATE/pipe" || { finish invalid -; return; }
  state running - || return 1
  if [ -e cancel ] || [ -e deny ] || ! enabled; then finish cancelled -; return; fi
  # A bounded reader, not ulimit -f: a command's unrelated file writes must not
  # be truncated by the stdout quota. One extra byte distinguishes exact fits.
  head -c "$((LIMIT+1))" < "$PRIVATE/pipe" > "$PRIVATE/out" 9>&- 3>&- &
  reader=$!
  (cd / && exec setsid "$SH" "$PRIVATE/script") > "$PRIVATE/pipe" 2>&1 </dev/null 9>&- 3>&- &
  child=$!
  # SECONDS is integral. Never expire a one-second budget on the next tick.
  end=$((SECONDS+budget+1))
  outcome=done
  rc=-
  while kill -0 "$child" 2>/dev/null; do
    if ! enabled; then outcome=interrupted; break; fi
    if [ -e cancel ]; then outcome=cancelled; break; fi
    if [ "$SECONDS" -ge "$end" ]; then outcome=timeout; break; fi
    if ! kill -0 "$reader" 2>/dev/null && [ "$(stat -c %s "$PRIVATE/out" 2>/dev/null)" -gt "$LIMIT" ]; then outcome=output_cap; break; fi
    pulse
    sleep 0.1
  done
  if [ "$outcome" = done ]; then
    wait "$child"; rc=$?
    if kill -0 -- "-$child" 2>/dev/null; then
      kill -TERM -- "-$child" 2>/dev/null || :
      sleep 0.2
      kill -KILL -- "-$child" 2>/dev/null || :
    fi
    child=
  else
    stop_group
  fi
  tries=0
  while kill -0 "$reader" 2>/dev/null && [ "$tries" -lt 20 ]; do sleep 0.05; tries=$((tries+1)); done
  if kill -0 "$reader" 2>/dev/null; then
    stop_reader
    outcome=output_error
  else
    wait "$reader" || outcome=output_error
    reader=
  fi
  size=$(stat -c %s "$PRIVATE/out") || outcome=output_error
  if [ "${size:-0}" -gt "$LIMIT" ]; then outcome=output_cap; size=$LIMIT; fi
  if [ "$outcome" != output_error ]; then
    head -c "$LIMIT" "$PRIVATE/out" | publish output || outcome=output_error
    [ "$(stat -c %s output 2>/dev/null)" = "$size" ] || outcome=output_error
  fi
  [ "$outcome" = done ] || rc=-
  COUNT=$((COUNT+1))
  [ "$rc" = 0 ] || FAIL=$((FAIL+1))
  LAST=$rc
  finish "$outcome" "$rc"
}

process_one() {
  regular ready && [ ! -e claimed ] && [ ! -e state ] || return 0
  mv ready claimed || return 0
  meta=$(head -c 100 claimed) || return 1
  budget=${meta#* }
  case "$budget" in ''|*[!0-9]*|0*|????*) finish invalid -; return ;; esac
  if [ "$meta" != "$GEN $budget" ] || [ "$budget" -gt 600 ]; then finish expired -; return; fi
  if [ -e deny ]; then finish refused -; return; fi
  if [ -e cancel ]; then finish cancelled -; return; fi
  BUSY=$id
  heartbeat || exit 1
  review || exit 1
  rm -f "$PRIVATE/script" "$PRIVATE/pipe" "$PRIVATE/out"
  BUSY=-
  heartbeat || exit 1
}
scan() {
  for dir in "$JOBS"/req-*; do
    [ -e "$dir/claimed" ] || [ -e "$dir/ready" ] || continue
    enabled || exit 0
    [ -d "$dir" ] && [ ! -L "$dir" ] || continue
    id=${dir##*/}
    stamp=${id#req-}; stamp=${stamp%%-*}; nonce=${id##*-}
    case "$stamp" in *[!0-9]*) continue ;; esac
    case "$nonce" in *[!a-f0-9]*) continue ;; esac
    [ "${#stamp}" -eq 13 ] && [ "${#nonce}" -eq 32 ] && [ "$id" = "req-$stamp-$nonce" ] || continue
    cd -P "$dir" || continue
    [ "$PWD" = "$dir" ] || exit 1
    if regular claimed; then
      # Never run an orphan again, even if it died before writing a result.
      case "$(regular state && head -c 32 state 2>/dev/null)" in
        ''|running*|waiting_approval*) finish interrupted - || exit 1 ;;
        *) rm -f claimed command purpose approve deny cancel ;;
      esac
    elif [ -e ready ]; then
      process_one || exit 1
    fi
    cd "$MODDIR" || exit 1
  done
}
log 'waiting for review1 queue'
while enabled && { [ ! -d "$JOBS" ] || [ ! -p "$FIFO" ]; }; do sleep 2; done
enabled || exit 0
[ "$(cd -P "$JOBS" && pwd -P)" = "$JOBS" ] && [ ! -L "$FIFO" ] || exit 1
if regular "$BASE/status"; then
  read -r proto old ver ts c f rest < "$BASE/status" || :
  case "$c" in ''|*[!0-9]*|0*|??????????*) ;; *) COUNT=$c ;; esac
  case "$f" in ''|*[!0-9]*|0*|??????????*) ;; *) FAIL=$f ;; esac
fi
exec 3<>"$FIFO" || exit 1
log "ready $GEN"
while enabled; do
  if [ ! -p "$FIFO" ] || [ -L "$FIFO" ] || [ ! -d "$JOBS" ]; then sleep 2; continue; fi
  if [ ! "$FIFO" -ef "/proc/$$/fd/3" ]; then exec 3<>"$FIFO" || exit 1; fi
  if regular "$BASE/restart"; then
    target=$(at_base && head -c 64 restart && rm -f restart) || exit 1
    if [ "$target" = "$GEN" ]; then
      pending=no
      for flag in "$JOBS"/req-*/ready "$JOBS"/req-*/claimed; do
        if [ -e "$flag" ]; then pending=yes; break; fi
      done
      if [ "$pending" = no ]; then
        log "restart $GEN"
        sleep 1
        exec "$SH" "$MODDIR/dsh-root.sh" 9>&- 3>&-
        exit 1
      fi
    fi
  fi
  pulse
  scan
  read -r -t 5 _ <&3 || :
done
