#!/bin/bash
# Bundled into bardolier-web as /usr/local/share/bardolier/statusline.sh (cli-spec.md §9, phase 51).
# Claude Code status line: model | dir | git branch | context used % | rate limits
input=$(cat)

model=$(echo "$input" | jq -r '.model.display_name // empty')
cwd=$(echo "$input" | jq -r '.workspace.current_dir // .cwd // empty')
used=$(echo "$input" | jq -r '.context_window.used_percentage // empty')
five=$(echo "$input" | jq -r '.rate_limits.five_hour.used_percentage // empty')
week=$(echo "$input" | jq -r '.rate_limits.seven_day.used_percentage // empty')

dir="${cwd/#$HOME/~}"
dir="${dir##*/}"
[ -z "$dir" ] && dir="/"

branch=""
if [ -n "$cwd" ]; then
  branch=$(git --no-optional-locks -C "$cwd" symbolic-ref --short HEAD 2>/dev/null \
    || git --no-optional-locks -C "$cwd" rev-parse --short HEAD 2>/dev/null)
fi

out=""
[ -n "$model" ] && out=$(printf '\033[36m%s\033[0m' "$model")
out="$out $(printf '\033[34m%s\033[0m' "$dir")"
[ -n "$branch" ] && out="$out $(printf '\033[32m(%s)\033[0m' "$branch")"
[ -n "$used" ] && out="$out $(printf 'ctx:%.0f%%' "$used")"
rl=""
[ -n "$five" ] && rl="5h:$(printf '%.0f' "$five")%"
[ -n "$week" ] && rl="$rl 7d:$(printf '%.0f' "$week")%"
[ -n "$rl" ] && out="$out $(printf '\033[33m%s\033[0m' "${rl# }")"

printf '%s' "${out# }"
