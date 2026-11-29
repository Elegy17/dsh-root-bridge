#!/system/bin/sh
# DSH Go root 桥 v1.3.0：FIFO 叫醒 + 5 秒兜底，空闲时不轮询、不 fork
# 1.3.0 新增：
#   - status/stat 状态文件：count（累计执行）、fail（失败数）、busy（执行中的请求）、last（最近退出码）
#   - 日志记录命令摘要（前 120 字节，换行转空格），便于审计
#   - 重启后从 stat 恢复计数，不丢失

MODDIR=${0%/*}
BASE=/data/user/0/io.github.ccch1mneyyy.dsh_app/files/runtime/rootfs/root/rootctl
IN=$BASE/in
OUT=$BASE/out
ST=$BASE/status
FIFO=$BASE/wake
STAT=$ST/stat
LOG=/data/adb/dsh_root_bridge.log
export PATH=/data/adb/magisk:/system/bin:/system/xbin:$PATH

echo $$ > "$MODDIR/pid"
trap 'rm -f "$MODDIR/pid"' EXIT
echo "$(date '+%F %T') 守护启动 pid=$$" >> "$LOG"

# 从上次的 stat 恢复计数（App 重装会重建队列目录，计数从头开始）
COUNT=0
FAIL=0
BUSY=
LAST=-
if [ -f "$STAT" ]; then
  c=$(sed -n 's/^count=//p' "$STAT" 2>/dev/null | tail -1)
  fl=$(sed -n 's/^fail=//p' "$STAT" 2>/dev/null | tail -1)
  ls=$(sed -n 's/^last=//p' "$STAT" 2>/dev/null | tail -1)
  case "$c" in ''|*[!0-9]*) ;; *) COUNT=$c ;; esac
  case "$fl" in ''|*[!0-9]*) ;; *) FAIL=$fl ;; esac
  [ -n "$ls" ] && LAST=$ls
fi

write_stat() {
  printf 'count=%s\nfail=%s\nbusy=%s\nlast=%s\n' "$COUNT" "$FAIL" "$BUSY" "$LAST" > "$STAT" 2>/dev/null
  chmod 644 "$STAT" 2>/dev/null
  chcon u:object_r:app_data_file:s0 "$STAT" 2>/dev/null
}

run_pending() {
  for f in "$IN"/*.sh; do
    [ -f "$f" ] || continue
    n=${f##*/}
    n=${n%.sh}
    BUSY=$n
    write_stat
    cmd=$(head -c 120 "$f" 2>/dev/null | tr '\n\r\t' '   ' | tr -d '"' | sed 's/  */ /g')
    /system/bin/timeout 600 sh "$f" >"$OUT/$n.out" 2>&1
    code=$?
    echo "$code" > "$ST/$n.code"
    chmod 644 "$OUT/$n.out" "$ST/$n.code" 2>/dev/null
    chcon u:object_r:app_data_file:s0 "$OUT/$n.out" "$ST/$n.code" 2>/dev/null
    rm -f "$f"
    COUNT=$((COUNT+1))
    [ "$code" -eq 0 ] || FAIL=$((FAIL+1))
    LAST=$code
    BUSY=
    write_stat
    echo "$(date '+%F %T') 执行 $n 命令 \"$cmd\" 退出码 $code" >> "$LOG"
  done
}

# 等 App 建好目录和唤醒 FIFO，先不占任何资源
while [ ! -d "$IN" ] || [ ! -d "$OUT" ] || [ ! -d "$ST" ] || [ ! -p "$FIFO" ]; do
  sleep 5
done

# 读写方式打开，避免 open 阻塞
exec 3<>"$FIFO" || exit 1
echo "$(date '+%F %T') 就绪" >> "$LOG"

# 心跳只建一次，之后只改内容，不重复 chmod/chcon
date +%s > "$ST/alive" 2>/dev/null
chmod 644 "$ST/alive" 2>/dev/null
chcon u:object_r:app_data_file:s0 "$ST/alive" 2>/dev/null
write_stat
run_pending

beat=0
check=0
while true; do
  read -t 5 -r _ <&3 2>/dev/null
  run_pending
  beat=$((beat+1))
  if [ "$beat" -ge 12 ]; then
    beat=0
    date +%s > "$ST/alive" 2>/dev/null
    write_stat
    check=$((check+1))
    if [ "$check" -ge 6 ]; then
      check=0
      cur=$(ls -i "$FIFO" 2>/dev/null | awk '{print $1}')
      fd=$(ls -i /proc/self/fd/3 2>/dev/null | awk '{print $1}')
      if [ -n "$cur" ] && [ "$cur" != "$fd" ]; then
        exec 3>&-
        while [ ! -p "$FIFO" ]; do sleep 5; done
        exec 3<>"$FIFO"
      fi
    fi
  fi
done
