#!/usr/bin/env bash

set +x +v
set +u
set +C +a +k
shopt -u nocasematch
set -eo pipefail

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
cd -P -- ../.. || fail "$layout_error"
workspace=$PWD

# Settings.
lab_id=$folder_id # Match the enclosing labs/<lab id>/ folder.
# End settings.

[[ "$lab_id" == "$folder_id" ]] || fail "The lab id setting must match the folder name. $layout_error"
checksum=$(printf '%s' "$workspace" | cksum)
lab_name=$lab_id-${checksum%% *}

command -v limactl >/dev/null || fail 'limactl is not on the PATH.'
[[ "$HOME" == /* ]] || fail 'HOME must be an absolute path.'
export LIMA_HOME="$HOME/.lima-labs"
# Keep configuration that Lima's driver writes (such as GLib settings) with the lab.
export XDG_CONFIG_HOME="$LIMA_HOME/_config"
[[ ! -L "$LIMA_HOME" && ! -L "$XDG_CONFIG_HOME" ]] || fail 'The Lima lessons folder and its _config must not be symbolic links.'
client_seconds=10

lima_command() {
  local seconds=$1
  shift
  with_limit "$seconds" limactl "$@" 9<&-
}

[[ -t 0 ]] || fail 'Input is not a terminal.'

if ! running=$(lima_command "$client_seconds" list --format '{{.Status}}' "$lab_name" 2>/dev/null) ||
  [[ "$running" != Running ]]; then
  fail "The lab is not started. Start it with the Run button of the lab on the lesson's page (\`teach serve --labs\`), or run \`labs/$lab_id/up.sh\` from the course's folder."
fi

exec limactl shell "$lab_name"
