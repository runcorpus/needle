#!/usr/bin/env bash
# A bounded, read-only snapshot. Do not print process arguments or environments.
set -eu

echo "[resources] $(date -u +%FT%TZ)"
if [[ ! -r /proc/meminfo ]]; then
  echo "[resources] Linux /proc metrics unavailable"
  exit 0
fi

echo '[resources] memory (MiB)'
free -m
echo '[resources] CPU load'
cat /proc/loadavg
echo '[resources] cumulative CPU counters (compare successive snapshots)'
awk '$1 == "cpu" { print }' /proc/stat
echo '[resources] disk (MiB)'
df -m / "${RUNNER_TEMP:-/tmp}"
echo '[resources] largest resident processes (RSS in KiB; CPU is lifetime average)'
ps -eo pid,ppid,comm,rss,pcpu --sort=-rss | sed -n '1,21p'
echo '[resources] Node, Bun and Corpus processes'
ps -eo pid,ppid,comm,rss,pcpu | awk 'NR == 1 || $3 ~ /^(node|bun|corpus|corpusd)$/ { print }'
echo '[resources] host OOM counter'
awk '$1 == "oom_kill" { print }' /proc/vmstat

# cgroup v2 paths may identify a container subtree instead of the mount root.
resource_group=$(awk -F: '$1 == "0" { print $3 }' /proc/self/cgroup)
resource_dir="/sys/fs/cgroup${resource_group}"
if [[ ! -d "$resource_dir" ]]; then resource_dir=/sys/fs/cgroup; fi
for metric in memory.current memory.peak memory.max memory.events memory.pressure cpu.pressure; do
  if [[ -r "$resource_dir/$metric" ]]; then
    echo "[resources] cgroup $metric"
    cat "$resource_dir/$metric"
  fi
done
