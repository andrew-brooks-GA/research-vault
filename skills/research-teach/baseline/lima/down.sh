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

# Cache layout documented at https://lima-vm.io/docs/dev/internals/#lima-cache-directory-librarycacheslima
# The macOS location is documented. The cache lookup was exercised on Linux.
case $(uname -s) in
  Darwin) cache=$HOME/Library/Caches/lima ;;
  *) cache=${XDG_CACHE_HOME:-$HOME/.cache}/lima ;;
esac

instance_folder=$LIMA_HOME/$lab_name
cleanup_seconds=30
instance_format='{{printf "%s\t%s\t%s" .Name .Status .Config.Message}}'

lock_lab() {
  # Lock the lab folder without creating a lock file. The lock dies with the script.
  exec 9<"$script_folder"
  with_limit "$client_seconds" perl -MFcntl=LOCK_EX,LOCK_NB -e 'exit !flock(STDIN, LOCK_EX | LOCK_NB)' <&9
}

remove_instance() {
  [[ ! -L "$instance_folder" ]] || return 1
  [[ -e "$instance_folder" ]] || return 0
  # An interrupted create can leave the directory before writing lima.yaml.
  if [[ ! -e "$instance_folder/lima.yaml" ]] && rmdir -- "$instance_folder" 2>/dev/null; then
    return 0
  fi
  lima_command "$cleanup_seconds" stop --force "$lab_name" || :
  lima_command "$cleanup_seconds" delete --force "$lab_name" || :
  [[ ! -e "$instance_folder" && ! -L "$instance_folder" ]]
}

report_instances() {
  printf 'Lima lessons folder: %s\n' "$LIMA_HOME"
  printf 'List instances and marks: LIMA_HOME=%q limactl list --format %q\n' "$LIMA_HOME" "$instance_format"
  printf 'To remove one, replace NAME in: LIMA_HOME=%q limactl delete --force NAME\n' "$LIMA_HOME"
  local listing
  # Wait for the stderr filter before reporting a failed list. Keep stdout separate.
  listing=$({
    lima_command "$client_seconds" list --format "$instance_format" 2>&1 1>&3 |
      perl -ne 'print unless /^time="[^"]*" level=warning msg="No instance found\. Run `limactl create` to create an instance\."\r?$/' >&2
  } 3>&1) || return 1
  if [[ -n "$listing" ]]; then
    printf '%s\n' "$listing"
  else
    printf 'No lesson machines are in %s.\n' "$LIMA_HOME"
  fi
}

lock_lab || fail 'The lab is busy. Run the down script again when the current start or stop ends.'
status=0
remove_instance || status=1
if (( status != 0 )); then
  printf 'Could not remove the Lima instance %s.\n' "$lab_name" >&2
fi
printf 'Kept the Lima lessons folder and its configuration, and the image cache at %s.\n' "$cache"
report_instances || printf '%s\n' 'Could not list the Lima lessons folder.' >&2
exit "$status"
