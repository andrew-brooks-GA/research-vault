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
# One URL and SHA-256 digest per architecture. Leave an array empty to omit that image.
image_x86_64=(
  https://cloud-images.ubuntu.com/releases/resolute/release-20260720/ubuntu-26.04-server-cloudimg-amd64.img
  sha256:117816726abbdefc5ef3e38902e81a76f1c76c3610e709999d0885f9d5d9b477
)
image_aarch64=(
  https://cloud-images.ubuntu.com/releases/resolute/release-20260720/ubuntu-26.04-server-cloudimg-arm64.img
  sha256:7bcf159e29ad0000bfed9c57875908c39268f5ed1257f4958fa6a9f5f60edd54
)
image_download_mib=821
image_policy=local # Set to download to allow an image download.
cpus=2
memory_mib=2048
disk_gib=8
download_seconds=600
# First start depends on Lima's internal_netplanOptional parameter.
# Without it, first start took about 135 seconds on Linux.
start_seconds=240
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

check_number() {
  local value=$1 maximum=$2 setting=$3
  [[ "$value" =~ ^[1-9][0-9]{0,8}$ ]] && (( value <= maximum )) ||
    fail "Set $setting to a whole number from 1 to $maximum."
}
check_number "$image_download_mib" 999999999 image_download_mib
check_number "$cpus" 999999999 cpus
check_number "$memory_mib" 999999999 memory_mib
check_number "$disk_gib" 999999999 disk_gib
check_number "$download_seconds" 7200 download_seconds
check_number "$start_seconds" 7200 start_seconds
image_arch=$(uname -m)
case "$image_arch" in
  x86_64) image=("${image_x86_64[@]}") ;;
  arm64|aarch64) image_arch=aarch64; image=("${image_aarch64[@]}") ;;
  *) image=() ;;
esac
(( ${#image[@]} > 0 )) ||
  fail "This lesson has no Lima image for this computer's architecture ($image_arch)."
image_url=${image[0]}
image_digest=${image[1]}
[[ "$image_url" =~ ^https?://[^[:space:]]+$ && "$image_digest" =~ ^sha256:[a-f0-9]{64}$ ]] ||
  fail "Set the image URL and SHA-256 digest for $image_arch."

started="The lab seems to be started. Run the lab's down script first."
lima_command "$client_seconds" --version >/dev/null || fail 'limactl does not answer.'
lock_lab || fail "$started"
[[ ! -e "$instance_folder" && ! -L "$instance_folder" ]] || fail "$started"

choice_file=$script_folder/image-choice.local
choice_error='Image choice must be local or download. Check image_policy in the lesson settings.'
if [[ -e "$choice_file" || -L "$choice_file" ]]; then
  choice_error="Image choice must be local or download. Edit or delete $choice_file."
  [[ -f "$choice_file" && -r "$choice_file" ]] || fail "Cannot read image choice from $choice_file."
  # A successful read finds a NUL. At EOF, preserve all bytes for validation.
  if IFS= read -r -d '' image_policy < "$choice_file"; then
    fail "$choice_error"
  fi
  image_policy=${image_policy%$'\n'}
fi

location=$image_url
create_log_level=info
case "$image_policy" in
  download) ;;
  local)
    if ! data=$(with_limit "$client_seconds" bash -c '
        for url_file in "$1"/download/by-url-sha256/*/url; do
          data=${url_file%/url}/data
          if [[ -f "$url_file" && -f "$data" && -s "$data" && -r "$data" ]] &&
            grep -Fxq -- "$2" "$url_file"; then
            printf "%s" "$data"
            exit 0
          fi
        done
        exit 1
      ' bash "$cache" "$image_url" 9<&-); then
      printf -v download_command "printf '%%s\\\\n' download > %q" "labs/$lab_id/image-choice.local"
      fail "The image is not in Lima's cache at $cache. The download is about $image_download_mib MiB. To allow it, run from the workspace: $download_command"
    fi
    # Passing the file itself prevents a download even if the cache changes. Lima checks its digest.
    location=file://$data
    create_log_level=warn # Lima's normal image log also calls a local copy a download.
    ;;
  *) fail "$choice_error" ;;
esac

yaml_string() {
  with_limit "$client_seconds" perl -MJSON::PP=encode_json -MEncode=decode,FB_CROAK \
    -e 'print encode_json(decode("UTF-8", $ARGV[0], FB_CROAK))' "$1" 9<&-
}
printf -v mark 'research-vault.lab=%s workspace=%q' "$lab_name" "$workspace"
yaml_location=$(yaml_string "$location") || fail 'Could not quote the image location.'
yaml_mark=$(yaml_string "$mark") || fail 'Could not quote the lab mark.'

printf 'Lima instance: %s\nImage: %s (%s)\nImage cache: %s\nImage policy: %s\n' \
  "$lab_name" "$image_url" "$image_digest" "$cache" "$image_policy"
if [[ "$image_policy" == download ]]; then
  printf 'A missing image downloads about %s MiB.\n' "$image_download_mib"
fi
printf '%s\n' \
  'On Linux the guest can reach the internet and services on this computer. This baseline adds no network limit.' \
  'No host folder is shared. Ports opened by guest programs are not forwarded.' \
  'On Linux Lima itself listens on two ports on 127.0.0.1, one for the guest SSH.' \
  'The guest user can use sudo without a password.'
printf 'Guest resources: %s CPUs, %s MiB memory and %s GiB disk. There is no guest process limit.\n' \
  "$cpus" "$memory_mib" "$disk_gib"
printf '%s\n' 'The image cache and Lima lessons folder with its configuration are kept after down.'
report_instances || fail 'Could not list the Lima lessons folder.'

step='create the Lima instance'
finish_start() {
  local status=$?
  trap '' TERM INT HUP
  if (( status != 0 )); then
    printf 'Failed step: %s\n' "$step" >&2
    remove_instance || printf '%s\n' 'Could not remove the Lima instance. Run the lab down script.' >&2
  fi
  exit "$status"
}
trap 'exit 143' TERM
trap 'exit 130' INT
trap 'exit 129' HUP
trap finish_start EXIT

# Ubuntu 26.04 can wait 120 seconds for the first-boot NIC rename. This is
# the workaround in Lima's Ubuntu template, without its unpinned image fallbacks.
if create_output=$(lima_command "$download_seconds" create --name "$lab_name" --tty=false \
    --log-level "$create_log_level" - 2>&1 <<EOF
images:
- location: $yaml_location
  arch: $image_arch
  digest: $image_digest
param:
  internal_netplanOptional: "true"
cpus: $cpus
memory: "${memory_mib}MiB"
disk: "${disk_gib}GiB"
plain: true
propagateProxyEnv: false
mounts: []
containerd: {system: false, user: false}
message: $yaml_mark
EOF
); then
  [[ -z "$create_output" ]] || printf '%s\n' "$create_output"
else
  printf '%s\n' "$create_output" >&2
  if [[ "$create_output" == *'instance name'*'too long'* ]]; then
    fail "The lab's name is too long for Lima's socket path under this home folder. The lesson's author must shorten the lab id."
  fi
  exit 1
fi

step='start the Lima instance'
lima_command "$start_seconds" start --tty=false "$lab_name"
printf 'Lima instance %s is ready. To stop, run labs/%s/down.sh from the workspace.\n' "$lab_name" "$lab_id"
