#!/usr/bin/env bash

set +x +v
set +u
set +C +a +k
shopt -u nocasematch
set -eo pipefail

# Settings.
lab_id=example # Match the enclosing labs/<lab id>/ folder.
# End settings.

export LC_ALL=C
unset CDPATH

fail() {
  printf '%s\n' "$1" >&2
  exit 1
}

client_limit_program='
    my $seconds = shift;
    exit 125 unless $seconds =~ /\A[0-9]{1,4}\z/ && $seconds >= 1 && $seconds <= 7200;
    my $pid = fork;
    exit 125 unless defined $pid;
    if (!$pid) { exec @ARGV or exit 127 }

    my $timed_out = 0;
    local $SIG{ALRM} = sub {
      $timed_out = 1;
      kill "TERM", $pid;
      sleep 2;
      kill "KILL", $pid;
    };
    alarm $seconds;
    my $waited;
    do { $waited = waitpid $pid, 0 } while $waited == -1 && $! == EINTR;
    my $status = $?;
    alarm 0;
    exit 124 if $timed_out;
    exit 125 if $waited == -1;
    exit(($status & 127) ? 128 + ($status & 127) : $status >> 8);
'

with_limit() {
  perl -MErrno=EINTR -e "$client_limit_program" "$@"
}

docker_command() {
  with_limit 60 docker --context "$context" "$@"
}

# The reference copy is refused here. Install it under a workspace's labs/<lab id>/.
layout_error='Run this script from a copy installed under the workspace folders labs/<lab id>/.'
script_parent=.
if [[ "$0" == */* ]]; then
  script_parent=${0%/*}
fi
cd -P -- "${script_parent:-/}" || fail "$layout_error"
script_folder=$PWD
folder_id=${script_folder##*/}
labs_folder=${script_folder%/*}
[[ "$folder_id" =~ ^[a-z][a-z0-9-]{0,39}$ && ${labs_folder##*/} == labs ]] ||
  fail "$layout_error"
[[ "$lab_id" == "$folder_id" ]] || fail "The lab id setting must match the folder name. $layout_error"
cd -P -- ../.. || fail "$layout_error"
workspace=$PWD
checksum=$(printf '%s' "$workspace" | cksum)
lab_name=$lab_id-${checksum%% *}
label=research-vault.lab=$lab_name
network_name=$lab_name-net
kubeconfig=$script_folder/kubeconfig.local

command -v docker >/dev/null || fail 'Docker is not on the PATH.'
command -v kind >/dev/null || fail 'kind is not on the PATH.'
context=$(with_limit 60 docker context show) || fail 'Cannot read the Docker context.'
[[ -n "$context" ]] || fail 'Cannot read the Docker context.'
export DOCKER_CONTEXT="$context" KIND_EXPERIMENTAL_PROVIDER=docker

kind_command() {
  local seconds=$1
  shift
  with_limit "$seconds" kind "$@" --name "$lab_name" --kubeconfig "$kubeconfig"
}

lab_networks() {
  docker_command network ls -q --filter "name=^$network_name$" --filter "label=$label"
}

remove_networks() {
  local networks id status=0
  networks=$(lab_networks) || return 1
  for id in $networks; do
    docker_command network rm "$id" || status=1
  done
  return "$status"
}

status=0
# Unlink the local file before kind can follow a link or read its contents.
rm -f -- "$kubeconfig" || fail 'Could not remove the lab kubeconfig.'
kind_command 60 delete cluster || status=1
remove_networks || status=1
exit "$status"
