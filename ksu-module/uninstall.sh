#!/system/bin/sh
# 不依赖可能已复用的 PID。守护在待命、审核和运行中都检查此标志。

MODDIR=${0%/*}
: > "$MODDIR/remove"
