#!/system/bin/sh
# 只有守护自己持锁。重复调用不杀进程，不删除锁文件。

MODDIR=${0%/*}
[ ! -e "$MODDIR/disable" ] && [ ! -e "$MODDIR/remove" ] || exit 0
/system/bin/sh "$MODDIR/dsh-root.sh" </dev/null >/dev/null 2>&1 &
