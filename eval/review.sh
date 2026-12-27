#!/usr/bin/env bash
set -u
export PATH="$HOME/.bun/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
ROOT="$(cd -- "$(dirname -- "$0")/.." && pwd -P)"
cd "$ROOT" || exit 1
DAYS=1; PER=8
while [ $# -gt 0 ]; do
  case "$1" in
    --days) DAYS="$2"; shift 2 ;;
    --per-harness) PER="$2"; shift 2 ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
done
DATE=$(date -u +%F)
OUT="eval/runs/$DATE-neon"
LOG="$OUT.log"
mkdir -p eval/runs eval/samples
result() { echo "{\"date\":\"$DATE\",\"status\":\"$1\",\"sample\":\"$SAMPLE\",\"completions\":${N:-0},\"report\":\"${2:-}\",\"summary\":\"${3:-}\",\"drift\":$DRIFT,\"log\":\"$ROOT/$LOG\"}"; }
SAMPLE=""; N=0
{
  echo "== $(date -u +%FT%TZ) review $DATE (last $DAYS day(s), up to $PER per harness)"
  bun install.ts status --check
} >> "$LOG" 2>&1
if [ $? -eq 0 ]; then DRIFT=false; else DRIFT=true; fi
SAMPLE=$(bun eval/sample_completions.ts --after install --days "$DAYS" --per-harness "$PER" \
  --seed "$DATE" --out "$ROOT/eval/samples/$DATE.jsonl" 2>> "$LOG") || { result sample-failed ""; exit 1; }
N=$(wc -l < "$SAMPLE" | tr -d ' ')
if [ "$N" -lt 5 ]; then
  echo "only $N plugin-only completions; scoring skipped" >> "$LOG"
  result skipped-too-few ""; exit 0
fi
shopt -s nullglob
PREV=""
for f in $(ls -t eval/runs/*-neon.json 2>/dev/null || true); do
  if [ "$f" != "$OUT.json" ]; then
    PREV="$f"
    break
  fi
done
PREV_ARGS=()
if [ -n "$PREV" ]; then
  PREV_ARGS=(--previous "$PREV")
fi
bun eval/score.ts --sample "$SAMPLE" --out "$OUT" "${PREV_ARGS[@]}" \
  --jobs 10 >> "$LOG" 2>&1 || { result score-failed ""; exit 1; }
bun eval/update_migration.ts --summary "$ROOT/$OUT.summary.json" >> "$LOG" 2>&1 || { result update-failed "$ROOT/$OUT.md" ""; exit 1; }
result scored "$ROOT/$OUT.md" "$ROOT/$OUT.summary.json"
