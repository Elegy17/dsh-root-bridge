#!/system/bin/sh
# 开机在 late_start 阶段拉起 root 桥守护

MODDIR=${0%/*}
[ -f "$MODDIR/disable" ] && exit 0
[ -f "$MODDIR/pid" ] && kill "$(cat "$MODDIR/pid")" 2>/dev/null
# 显式用系统 sh 启动，保证 read -t 可用
/system/bin/sh "$MODDIR/dsh-root.sh" >/dev/null 2>&1 &
