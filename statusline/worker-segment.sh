#!/bin/bash
# Compact DSH worker segment for claude-hud --extra-cmd (or any statusline).
# Merges all fresh status shards (~/.config/dsh-crew/status.d/*.json plus
# the legacy status.json during transition) so workers dispatched by ANY
# orchestrator on this machine are visible. Running jobs show tier, elapsed,
# and tokens; idle with history shows "⚙dsh ✓N"; no jobs prints nothing.
# Override the shard dir with $DSH_CREW_STATUS_DIR (mainly for tests).

command -v jq >/dev/null 2>&1 || exit 0

dir="${DSH_CREW_STATUS_DIR:-$HOME/.config/dsh-crew}"
files=()
for f in "$dir"/status.d/*.json "$dir"/status.json; do
  [ -f "$f" ] && files+=("$f")
done
[ ${#files[@]} -eq 0 ] && exit 0

for f in "${files[@]}"; do
  jq -c 'select(type == "object")' -- "$f" 2>/dev/null
done | jq -rs --argjson now "$(date +%s)" '
  def ktok:
    if (type == "number") and (isnan | not) and (isinfinite | not) and . >= 0 then
      if . >= 1000 then ((. / 100 | floor) / 10 | tostring) + "k" else (floor | tostring) end
    else "0" end;
  def ts_ms:
    if type == "number" then
      if (isnan | not) and (isinfinite | not) and . > 0 then
        if . >= 100000000000 then floor else (. * 1000 | floor) end
      else 0 end
    elif type == "string" then
      if test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]+)?Z$") then
        try (
          capture("^(?<base>[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})\\.?(?<frac>[0-9]*)Z$")
          | ((.base + "Z") | fromdateiso8601 * 1000)
            + (("1" + ((.frac // "") + "000")[:3] | tonumber) - 1000)
        ) catch 0
      else
        try (sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601 * 1000) catch 0
      end
    else 0 end;
  def elapsed:
    ((.startedAt | ts_ms) / 1000 | floor) as $st
    | if $st <= 0 then "0s"
      else
        ($now - $st) as $s
        | if $s < 0 then "0s"
          elif $s >= 60 then (($s / 60) | floor | tostring) + "m" + (($s % 60) | tostring) + "s"
          else ($s | tostring) + "s" end
      end;
  [.[]
    | (.updatedAt | ts_ms) as $shardTs
    | select($shardTs > (($now - 1800) * 1000))
    | if (.jobs | type) == "array" then .jobs[] else empty end
    | select(type == "object" and (.id | type) == "string" and .id != "")
    | ((.updatedAt | ts_ms) as $jts | if $jts > 0 then $jts else $shardTs end) as $mergeTs
    | . + { _mergeTs: $mergeTs }
  ] as $all
  | ($all | group_by(.id) | map(max_by(._mergeTs))) as $jobs
  | [$jobs[] | select(.status == "running")] as $r
  | ([$jobs[] | select(.status == "needs_input")] | length) as $n
  | ([$jobs[] | select(.status == "done")] | length) as $d
  | ([$jobs[] | select(.status == "failed" or .status == "cancelled" or .status == "cancelled_by_user")] | length) as $f
  | if (($r | length) + $n + $d + $f) == 0 then "" else
      "⚙dsh"
      + (if ($r | length) > 0 then
          " " + (($r | length) | tostring) + "▶"
          + ($r | map(
              (if (.tier | type) == "string" and .tier != "" then .tier else "worker" end)
              + " " + elapsed
              + " " + ((if (.tokens | type) == "object" then .tokens.input else 0 end) | ktok)
              + "/" + ((if (.tokens | type) == "object" then .tokens.output else 0 end) | ktok)
            ) | join(" · "))
        else "" end)
      + (if $n > 0 then " ?" + ($n | tostring) else "" end)
      + (if $d > 0 then " ✓" + ($d | tostring) else "" end)
      + (if $f > 0 then " ✗" + ($f | tostring) else "" end)
    end' 2>/dev/null
