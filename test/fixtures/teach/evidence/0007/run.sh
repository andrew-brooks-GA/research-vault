#!/usr/bin/env bash

cd -- "$(dirname -- "$0")/../.." || exit 1

run_step() {
  printf '$'
  printf ' %s' "$@"
  printf '\n'
  "$@" 2>&1
  step_status=$?
  printf 'exit %s\n' "$step_status"
}

run_step evidence/0007/setup.sh
run_step ./check --dry-run --hints 7
fresh=$step_status
run_step evidence/0007/solution.sh
run_step ./check --dry-run --hints 7
solved=$step_status
run_step evidence/0007/setup.sh
run_step ./check --dry-run --hints 7
reset=$step_status

[[ $fresh == 1 && $solved == 0 && $reset == 1 ]]
