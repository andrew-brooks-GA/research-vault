#!/usr/bin/env bash

set +x +v
set +u
set +C +a +k
shopt -u nocasematch
set -eo pipefail

# Settings. In a lesson, edit this block and the prepare function below.
lab_id=example # Match the enclosing labs/<lab id>/ folder.
container_roles=(main) # For two containers, list two roles, such as server and client.
images=(alpine:3) # One image per role, in the same order.
# Each command runs through sh -c in place of the image's own command. Use an image with sh.
# Use single quotes so a secret is expanded inside the container, as in
# 'printf "%s\\n" "$LAB_LICENSE" | tool --token-stdin'.
container_commands=('while :; do sleep 3600; done') # One command per role, in the same order.
network_mode=none # Set to none, prepare or run.
image_policy=local # Use local images when available, or set to latest.
host_ports=() # Entries are 'role=hostport:containerport', for run only.
workspace_shares=() # Entries are 'role=workspace-relative-folder:/container/folder', read-only.
named_volumes=('main=data:/lab-data') # Entries are 'role=suffix:/container/folder', one per mount.
memory_mib=128 # Memory in MiB for each container.
pids_limit=256 # Maximum processes for each container.
disk_mib=128 # Free disk space in MiB needed by the whole lab.
secret_names=() # Names of exported variables.
pull_seconds=600 # Time limit for each image pull.
prepare_seconds=60 # Time limit for each container's prepare command.
# End settings.

# Prepare step. Set prepare_command to the command and arguments for the given role.
# For two roles, use a case on $1. An empty array skips that role.
# This function sets arguments before the plan. The command runs after the containers start.
# Read the secret from the environment or standard input inside the container.
#   prepare_command=(sh -c 'printenv LAB_LICENSE | tool login --token-stdin')
# This keeps the value out of Docker arguments and the login command's arguments.
# The prepare function must itself return non-zero on failure.
prepare() {
  prepare_command=(sh -c ':')
}

export LC_ALL=C
unset CDPATH

fail() {
  printf '%s\n' "$1" >&2
  exit 1
}

with_limit() {
  with_client_limit 2 "$@"
}

client_limit_program='
    my $grace = shift;
    my $seconds = shift;
    exit 125 unless $seconds =~ /\A[0-9]{1,4}\z/ && $seconds >= 1 && $seconds <= 7200;
    my $pid = fork;
    exit 125 unless defined $pid;
    if (!$pid) { exec @ARGV or exit 127 }

    my $timed_out = 0;
    local $SIG{ALRM} = sub {
      $timed_out = 1;
      kill "TERM", $pid;
      sleep $grace;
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

with_client_limit() {
  perl -MErrno=EINTR -e "$client_limit_program" "$@"
}

docker_command() {
  with_limit 60 docker --context "$context" "$@"
}

check_secret_values() {
  local setting=$1 secret value argument
  shift
  for secret in "${secret_names[@]}"; do
    value=${!secret}
    [[ -n "$value" ]] || continue
    for argument in "$@"; do
      [[ "$argument" != *"$value"* ]] || fail "Setting $setting contains the value of secret $secret."
    done
  done
}

for secret in "${secret_names[@]}"; do
  [[ "$secret" =~ ^[A-Z_][A-Z0-9_]*$ ]] || fail 'Invalid secret name.'
done
check_secret_values lab_id "$lab_id"
check_secret_values container_roles "${container_roles[@]}"
check_secret_values images "${images[@]}"
check_secret_values container_commands "${container_commands[@]}"
check_secret_values network_mode "$network_mode"
check_secret_values image_policy "$image_policy"
check_secret_values host_ports "${host_ports[@]}"
check_secret_values workspace_shares "${workspace_shares[@]}"
check_secret_values named_volumes "${named_volumes[@]}"
check_secret_values memory_mib "$memory_mib"
check_secret_values pids_limit "$pids_limit"
check_secret_values disk_mib "$disk_mib"
check_secret_values pull_seconds "$pull_seconds"
check_secret_values prepare_seconds "$prepare_seconds"

# The reference copy is refused here. Install it under a workspace's labs/<lab id>/.
layout_error='Run this script from a copy installed under the workspace folders labs/<lab id>/.'
script_parent=.
if [[ "$0" == */* ]]; then
  script_parent=${0%/*}
fi
cd -P -- "${script_parent:-/}" || fail "$layout_error"
script_folder=$PWD
check_secret_values 'lab folder' "$script_folder"
labs_folder=${script_folder%/*}
[[ "$lab_id" =~ ^[a-z][a-z0-9-]{0,39}$ && ${labs_folder##*/} == labs ]] ||
  fail "$layout_error"
[[ "$lab_id" == "${script_folder##*/}" ]] || fail "The lab id setting must match the folder name. $layout_error"
cd -P -- ../.. || fail "$layout_error"
workspace=$PWD
checksum=$(printf '%s' "$workspace" | cksum)
lab_name=$lab_id-${checksum%% *}
label=research-vault.lab=$lab_name
network_name=$lab_name-net
check_secret_values 'lab label' "$label"
check_secret_values 'network name' "$network_name"

image_record=$script_folder/lab-images.local
image_record_header='# research-vault lab images v1'
image_record_temp=''
check_image_record() {
  if [[ -e "$image_record" || -L "$image_record" ]]; then
    [[ -f "$image_record" && ! -L "$image_record" ]] &&
      perl -MFcntl=O_RDONLY,O_NOFOLLOW,O_NONBLOCK -e '
        my ($path, $marker) = @ARGV;
        sysopen(my $file, $path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK) or exit 1;
        exit 1 unless -f $file;
        read($file, my $header, length($marker) + 1) or exit 1;
        exit !( $header eq "$marker\n" || $header eq $marker );
      ' "$image_record" "$image_record_header" ||
      fail "Cannot replace the unrecognised image record $image_record."
  fi
}
check_image_record

case "$network_mode" in
  none) internet="no route to the internet from the lab's containers" ;;
  prepare) internet="used during preparation (including any image download), then no route to the internet from the lab's containers" ;;
  run) internet='used during preparation and while the lab runs (including any image download)' ;;
  *) fail 'Network setting must be none, prepare or run.' ;;
esac

check_number() {
  local value=$1 maximum=$2 message=$3
  [[ "$value" =~ ^[0-9]{1,9}$ ]] && (( 10#$value >= 1 && 10#$value <= maximum )) ||
    fail "$message"
}

require_role() {
  local known_role
  for known_role in "${container_roles[@]}"; do
    [[ "$known_role" != "$1" ]] || return 0
  done
  fail 'Each port, share and volume must name a role in this lab.'
}

check_mount_target() {
  case "$1" in
    *','*|*'"'*|*"'"*|*$'\n'*|*$'\r'*) fail 'Invalid container path for a share or volume.' ;;
    /*) ;;
    *) fail 'A share or volume needs an absolute container path.' ;;
  esac
}

remember_mount_target() {
  local role=$1 target=$2 component path='' entry
  local -a components
  check_mount_target "$target"
  IFS=/ read -r -a components <<< "$target"
  for component in "${components[@]}"; do
    case "$component" in
      ''|.) ;;
      ..) path=${path%/*} ;;
      *) path+="/$component" ;;
    esac
  done
  for entry in "${mount_targets[@]}"; do
    [[ "$entry" != "$role=${path:-/}" ]] ||
      fail "Mount paths must be distinct for each role: $role at $target"
  done
  mount_targets+=("$role=${path:-/}")
}

add_image() {
  local known_image
  for known_image in "${distinct_images[@]}"; do
    [[ "$known_image" != "$1" ]] || return 0
  done
  distinct_images+=("$1")
}

add_volume() {
  local known_volume
  for known_volume in "${volume_names[@]}"; do
    [[ "$known_volume" != "$1" ]] || return 0
  done
  volume_names+=("$1")
}

check_settings() {
  local role port host_port share source_and_target source folder volume suffix image
  local index expected=0 seen_roles=' ' seen_ports=' '
  local -a mount_targets=()
  [[ -n "${!container_roles[*]}" && "${!container_roles[*]}" == "${!images[*]}" &&
     "${!container_roles[*]}" == "${!container_commands[*]}" ]] ||
    fail 'Set the same non-zero number of roles, images and commands at matching indices.'
  for index in "${!container_roles[@]}"; do
    [[ "$index" == "$expected" ]] || fail 'Container role, image and command indices must be consecutive from zero.'
    expected=$((expected + 1))
  done
  for role in "${container_roles[@]}"; do
    [[ "$role" =~ ^[a-z][a-z0-9-]{0,19}$ ]] || fail 'Invalid container role name.'
    [[ "$seen_roles" != *" $role "* ]] || fail 'Container role names must be distinct.'
    seen_roles+="$role "
  done
  for image in "${images[@]}"; do
    [[ -n "$image" && "$image" != -* ]] || fail 'Each container role needs an image.'
    add_image "$image"
  done
  check_number "$memory_mib" 999999999 'Memory must be a whole number from 1 to 999999999 MiB.'
  check_number "$pids_limit" 32768 'Process limit must be a whole number from 1 to 32768.'
  check_number "$disk_mib" 999999999 'Disk space must be a whole number from 1 to 999999999 MiB.'
  check_number "$pull_seconds" 7200 'Pull time limit must be a whole number from 1 to 7200 seconds.'
  check_number "$prepare_seconds" 7200 'Prepare time limit must be a whole number from 1 to 7200 seconds.'
  memory_mib=$((10#$memory_mib))
  pids_limit=$((10#$pids_limit))
  disk_mib=$((10#$disk_mib))
  pull_seconds=$((10#$pull_seconds))
  prepare_seconds=$((10#$prepare_seconds))
  check_secret_values memory_mib "$memory_mib"
  check_secret_values pids_limit "$pids_limit"
  check_secret_values disk_mib "$disk_mib"
  check_secret_values pull_seconds "$pull_seconds"
  check_secret_values prepare_seconds "$prepare_seconds"
  [[ "$network_mode" == run || ${#host_ports[@]} -eq 0 ]] ||
    fail 'Host ports require the run network setting.'
  for port in "${host_ports[@]}"; do
    [[ "$port" =~ ^([^=]+)=([0-9]{1,5}):([0-9]{1,5})$ ]] ||
      fail 'Set ports as role=hostport:containerport.'
    require_role "${BASH_REMATCH[1]}"
    host_port=${BASH_REMATCH[2]}
    check_number "$host_port" 65535 'Host port must be from 1 to 65535.'
    check_number "${port##*:}" 65535 'Container port must be from 1 to 65535.'
    host_port=$((10#$host_port))
    check_secret_values host_ports "$host_port" "127.0.0.1:${port#*=}"
    [[ "$seen_ports" != *" $host_port "* ]] || fail "Host ports must be distinct: $host_port"
    seen_ports+="$host_port "
  done

  # Resolve bind sources before printing the plan and use those same paths for Docker.
  for index in "${!workspace_shares[@]}"; do
    share=${workspace_shares[index]}
    [[ "$share" == *=*:* ]] || fail 'Set shares as role=workspace-relative-folder:/container/folder.'
    require_role "${share%%=*}"
    source_and_target=${share#*=}
    remember_mount_target "${share%%=*}" "${source_and_target#*:}"
    source=${source_and_target%%:*}
    [[ -n "$source" && "$source" != /* ]] || fail 'A share needs a workspace-relative folder.'
    cd -P -- "${workspace%/}/$source" ||
      fail "Cannot resolve shared folder: $source"
    folder=$PWD
    check_secret_values workspace_shares "$folder"
    case "$folder/" in
      "${workspace%/}/"*) share_folders[index]=$folder ;;
      *) fail "Shared folder is outside the workspace: $folder" ;;
    esac
  done
  cd -P -- "$workspace"
  for volume in "${named_volumes[@]}"; do
    [[ "$volume" == *=*:* ]] || fail 'Set volumes as role=suffix:/container/folder.'
    role=${volume%%=*}
    require_role "$role"
    volume=${volume#*=}
    suffix=${volume%%:*}
    [[ "$suffix" =~ ^[a-zA-Z0-9_.-]+$ ]] || fail 'Invalid volume name suffix.'
    remember_mount_target "$role" "${volume#*:}"
    check_secret_values named_volumes "$lab_name-$suffix"
    add_volume "$lab_name-$suffix"
  done
}

distinct_images=()
volume_names=()
share_folders=()
check_settings
for role in "${container_roles[@]}"; do
  check_secret_values container_roles "$lab_name-$role"
done

collect_prepare_commands() {
  local role prepare_command
  for role in "${container_roles[@]}"; do
    prepare_command=()
    if (( ${#secret_names[@]} > 0 )); then
      prepare "$role" >/dev/null 2>&1 || fail "Could not set prepare_command for $role."
    else
      prepare "$role" || fail "Could not set prepare_command for $role."
    fi
    check_secret_values prepare_command "${prepare_command[@]}"
    prepare_counts+=("${#prepare_command[@]}")
    prepare_args+=("${prepare_command[@]}")
  done
}

creating=0
lock_folder=$script_folder/.start.lock
lock_owned=0
cleanup_seconds=10
step='check the lab'
finish_start() {
  local status=$? containers id running
  local -a ids=()
  trap '' TERM INT HUP
  if (( status != 0 && creating )); then
    printf 'Failed step: %s\n' "$step" >&2
    if containers=$(cleanup_docker ps -aq --filter "label=$label" 2>/dev/null); then
      while IFS= read -r id; do
        if [[ -n "$id" ]]; then
          ids+=("$id")
        fi
      done <<< "$containers"
      if (( ${#ids[@]} > 0 )); then
        cleanup_docker stop --time 0 "${ids[@]}" >/dev/null 2>&1 ||
          cleanup_docker kill "${ids[@]}" >/dev/null 2>&1 || true
      fi
    else
      printf '%s\n' "Could not list lab containers to stop. Run the lab's down script." >&2
    fi
    if running=$(cleanup_docker ps --filter "label=$label" --format '{{.Names}}' 2>/dev/null); then
      if [[ -n "$running" ]]; then
        printf "Lab containers still running:\n%s\nRun the lab's down script.\n" "$running" >&2
      fi
    else
      printf '%s\n' "Could not check which lab containers are still running. Run the lab's down script." >&2
    fi
    printf '%s\n' "The lab did not start. The lab's down script removes what is left." >&2
  elif (( status != 0 && lock_owned )) && [[ "$step" != 'check the lab' ]]; then
    printf 'Failed step: %s\n' "$step" >&2
  fi
  if [[ -n "$image_record_temp" ]]; then
    rm -f -- "$image_record_temp" || status=1
  fi
  if (( lock_owned )); then
    rmdir -- "$lock_folder" || fail "Cannot remove the start lock. Delete the folder $lock_folder if it is stale."
  fi
  exit "$status"
}

cleanup_docker() {
  with_client_limit 0 "$cleanup_seconds" docker --context "$context" "$@"
}

trap finish_start EXIT
# Let mkdir finish even when the runner signals the process group. Handle a pending
# signal only after recording whether this start owns the lock.
lock_signal=0
trap 'lock_signal=143' TERM
trap 'lock_signal=130' INT
trap 'lock_signal=129' HUP
if (trap '' TERM INT HUP; exec mkdir -- "$lock_folder") 2>/dev/null; then
  lock_owned=1
else
  [[ ! -e "$lock_folder" && ! -L "$lock_folder" ]] ||
    fail "This lab already has a start lock. If it is stale, delete the folder $lock_folder."
  fail "Cannot create the start lock folder $lock_folder."
fi
trap 'cleanup_seconds=1; exit 143' TERM
trap 'cleanup_seconds=1; exit 130' INT
trap 'cleanup_seconds=1; exit 129' HUP
if (( lock_signal )); then
  cleanup_seconds=1
  exit "$lock_signal"
fi

choice_file=$script_folder/image-choice.local
choice_source="the lesson's setting"
choice_error='Image choice must be local or latest. Check image_policy in the lesson settings.'
no_pulls='With the none network setting, neither choice pulls an image.'
save_choice=0
if [[ -e "$choice_file" || -L "$choice_file" ]]; then
  choice_error="Image choice must be local or latest. Edit or delete $choice_file."
  [[ -f "$choice_file" && -r "$choice_file" ]] || fail "Cannot read image choice from $choice_file."
  # A successful read finds a NUL. At EOF, preserve all bytes for validation.
  if IFS= read -r -d '' image_policy < "$choice_file"; then
    fail "$choice_error"
  fi
  image_policy=${image_policy%$'\n'}
  choice_source="your file $choice_file"
elif [[ -t 0 ]]; then
  choice_error='Image choice must be local or latest. Run the start script again to answer.'
  if [[ "$network_mode" == none ]]; then
    printf '%s\n' "$no_pulls" >&2
  fi
  printf '%s ' 'Use the image already on this computer when there is one, or always get the newest? [local/latest, default: local]' >&2
  if IFS= read -r answer || [[ -n "$answer" ]]; then
    image_policy=${answer:-local}
    save_choice=1
    choice_source="your file $choice_file"
  fi
fi
case "$image_policy" in
  local|latest) ;;
  *) fail "$choice_error" ;;
esac
check_secret_values image_policy "$image_policy"

prepare_counts=()
prepare_args=()
collect_prepare_commands

if (( save_choice )); then
  perl -MFcntl=O_WRONLY,O_CREAT,O_EXCL -e '
    sysopen(my $file, $ARGV[0], O_WRONLY | O_CREAT | O_EXCL) or exit 1;
    print {$file} "$ARGV[1]\n" or exit 1;
    close $file or exit 1;
  ' "$choice_file" "$image_policy" || fail "Cannot write image choice to $choice_file."
fi

context=$(with_limit 60 docker context show) || fail 'Cannot read the Docker context.'
[[ -n "$context" ]] || fail 'Cannot read the Docker context.'
check_secret_values 'Docker context' "$context"
if (( ${#workspace_shares[@]} > 0 )); then
  endpoint=$(with_limit 60 docker context inspect "$context" --format '{{.Endpoints.docker.Host}}') ||
    fail 'Cannot read the Docker context endpoint.'
  [[ "$endpoint" == unix://* ]] || fail 'Shared folders require a local Docker socket.'
fi
info=$(docker_command info --format '{{.Name}}{{"\n"}}{{.MemTotal}}{{"\n"}}{{.DockerRootDir}}') ||
  fail 'The Docker daemon did not answer.'
{
  IFS= read -r daemon
  IFS= read -r daemon_memory
  IFS= read -r docker_root
} <<< "$info" || fail 'Docker info did not include the daemon name, memory and root folder.'

# Docker Desktop's root is in its VM. Check the host disk when the root is inaccessible.
disk_path=$docker_root
if [[ ! -d "$disk_path" ]]; then
  disk_path=${HOME:-$workspace}
fi
check_secret_values 'Docker daemon name' "$daemon"
check_secret_values 'disk path' "$disk_path"

print_plan() {
  local i volume volume_and_target port share secret
  printf 'Docker target: context %s, daemon %s\n' "$context" "$daemon"
  printf 'Lab label: %s\nInternet use: %s\nNetwork: %s (%s)\n' \
    "$label" "$internet" "$network_name" "$network_mode"
  if [[ "$network_mode" != run ]]; then
    printf '%s\n' 'The containers can still reach services on this computer.'
  fi
  for i in "${!container_roles[@]}"; do
    printf 'Container: %s-%s (image %s)\n' "$lab_name" "${container_roles[i]}" "${images[i]}"
  done
  for volume in "${named_volumes[@]}"; do
    volume_and_target=${volume#*=}
    printf 'Volume: %s-%s for %s at %s\n' \
      "$lab_name" "${volume_and_target%%:*}" "${volume%%=*}" "${volume_and_target#*:}"
  done
  for port in "${host_ports[@]}"; do
    printf 'Host port: 127.0.0.1:%s for %s\n' "${port#*=}" "${port%%=*}"
  done
  for i in "${!workspace_shares[@]}"; do
    share=${workspace_shares[i]}
    printf 'Shared folder: %s (read-only) for %s at %s\n' \
      "${share_folders[i]}" "${share%%=*}" "${share#*:}"
  done
  printf 'Memory limit: %s MiB per container\nDisk space needed: %s MiB on %s\n' \
    "$memory_mib" "$disk_mib" "$disk_path"
  printf 'Process limit: %s per container\n' "$pids_limit"
  printf 'Image choice: %s (from %s). ' "$image_policy" "$choice_source"
  if [[ -e "$choice_file" || -L "$choice_file" ]]; then
    printf 'Edit or delete %s to change it.\n' "$choice_file"
  else
    printf 'Create %s holding local or latest to change it.\n' "$choice_file"
  fi
  if [[ "$network_mode" == none ]]; then
    printf '%s\n' "$no_pulls"
  fi
  for secret in "${secret_names[@]}"; do
    printf 'Secret name: %s\n' "$secret"
  done
  if (( ${#secret_names[@]} > 0 )); then
    printf '%s\n' "Each secret value is kept in the container's settings on this computer until the stop script removes the container."
    printf '%s\n' 'The output of the prepare step is not shown when secrets are set.'
  fi
  printf '%s\n' "An image's own anonymous volumes are removed with its container."
  printf 'Image kept after stop: %s\n' "${distinct_images[@]}"
}

require_empty_listing() {
  local objects
  objects=$(docker_command "$@" --filter "label=$label") || fail 'Cannot check for existing lab objects.'
  [[ -z "$objects" ]] || fail "The lab seems to be started. Run the lab's down script first."
}

preflight() {
  local available image pull_command secret volumes volume
  require_empty_listing ps -aq
  require_empty_listing network ls -q
  require_empty_listing volume ls -q

  [[ "$daemon_memory" =~ ^[0-9]{1,18}$ ]] &&
    (( 10#$daemon_memory / 1024 / 1024 >= memory_mib * ${#container_roles[@]} )) ||
    fail 'Not enough Docker memory for all lab containers.'
  available=$(df -Pk "$disk_path" | awk 'NR == 2 {print $4}') || fail 'Cannot check free disk space.'
  [[ "$available" =~ ^[0-9]{1,18}$ ]] && (( 10#$available / 1024 >= disk_mib )) ||
    fail 'Not enough free disk space.'
  if [[ "$network_mode" == none ]]; then
    for image in "${distinct_images[@]}"; do
      if ! docker_command image inspect "$image" --format '{{.Id}}' >/dev/null 2>&1; then
        printf -v pull_command 'docker pull %q' "$image"
        fail "Image is not available locally. Run $pull_command to get it."
      fi
    done
  fi
  for secret in "${secret_names[@]}"; do
    printenv "$secret" >/dev/null || fail "Required secret is not set in the environment: $secret"
  done
  if (( ${#volume_names[@]} > 0 )); then
    volumes=$(docker_command volume ls -q) || fail 'Cannot check existing volume names.'
    for volume in "${volume_names[@]}"; do
      [[ $'\n'"$volumes"$'\n' != *$'\n'"$volume"$'\n'* ]] ||
        fail "A volume named $volume already exists without the lab's label."
    done
  fi
}

start_container() {
  local index=$1 role=${container_roles[$1]} port secret i share folder volume
  local error status
  local args=(--name "$lab_name-$role" --label "$label" --label "research-vault.lab-path=$workspace" --pull never
    --memory "${memory_mib}m" --memory-swap "${memory_mib}m" --pids-limit "$pids_limit"
    --entrypoint sh)
  if [[ "$network_mode" != prepare ]]; then
    args+=(--network "$network_name")
  fi
  for port in "${host_ports[@]}"; do
    if [[ ${port%%=*} == "$role" ]]; then
      args+=(--publish "127.0.0.1:${port#*=}")
    fi
  done
  for i in "${!workspace_shares[@]}"; do
    share=${workspace_shares[i]}
    if [[ ${share%%=*} == "$role" ]]; then
      folder=${share_folders[i]//\"/\"\"}
      args+=(--mount "type=bind,\"source=$folder\",target=${share#*:},readonly,bind-recursive=disabled")
    fi
  done
  for volume in "${named_volumes[@]}"; do
    if [[ ${volume%%=*} == "$role" ]]; then
      volume=${volume#*=}
      args+=(--mount "type=volume,source=$lab_name-${volume%%:*},target=${volume#*:}")
    fi
  done
  for secret in "${secret_names[@]}"; do
    args+=(--env "$secret")
  done
  args+=("${images[index]}" -c "${container_commands[index]}")
  if (( ${#secret_names[@]} > 0 )); then
    if error=$(
      docker_command run -d "${args[@]}" 2>&1 >/dev/null | { head -c 6000; cat >/dev/null; }
    ); then
      return 0
    else
      status=$?
    fi
    if (( ${#error} < 5999 )); then
      show_run_error "${secret_names[@]}" <<< "$error"
    fi
    return "$status"
  else
    docker_command run -d "${args[@]}"
  fi
}

show_run_error() {
  # Redact overlapping occurrences as well. If the error cannot be shown,
  # finish_start still reports the step that failed.
  perl -e '
    my @values = grep { length } map { $ENV{$_} // "" } @ARGV;
    exit if grep { /[[:cntrl:]\x22\x27\x5c]/ } @values;
    while (<STDIN>) {
      chomp;
      next unless /^docker: / || /^Error response from daemon: /;
      exit if /[[:cntrl:]]/;
      my @hidden;
      for my $value (@values) {
        while (/(?=\Q$value\E)/g) {
          $hidden[$_] = 1 for $-[0] .. $-[0] + length($value) - 1;
        }
      }
      my $output = "";
      for my $index (0 .. length($_) - 1) {
        if (!$hidden[$index]) {
          $output .= substr($_, $index, 1);
        } elsif (!$index || !$hidden[$index - 1]) {
          $output .= "[hidden]";
        }
      }
      exit if grep { index($output, $_) >= 0 } @values;
      print "$output\n";
      last;
    }
  ' "$@" >&2 || true
}

run_prepare() {
  local index count offset=0
  for index in "${!container_roles[@]}"; do
    count=${prepare_counts[index]}
    if (( count > 0 )); then
      with_limit "$prepare_seconds" docker --context "$context" exec "$lab_name-${container_roles[index]}" \
        "${prepare_args[@]:offset:count}" || return $?
    fi
    offset=$((offset + count))
  done
}

show_other_folders() {
  local listings name other_lab number path exists
  local reported=' '
  listings=$(docker_command ps -a --filter label=research-vault.lab \
    --format '{{.Names}}{{"\t"}}{{.Label "research-vault.lab"}}') ||
    fail 'Could not list lab containers started from another folder.'
  while IFS=$'\t' read -r name other_lab; do
    number=${other_lab#"$lab_id"-}
    [[ "$other_lab" == "$lab_id"-* && "$other_lab" != "$lab_name" && "$number" =~ ^[0-9]+$ ]] || continue
    printf 'Container %s was started from another folder. Its label %s has a different number from %s.\n' \
      "$name" "$other_lab" "$lab_name"
    if path=$(docker_command inspect --format '{{with index .Config.Labels "research-vault.lab-path"}}{{.}}{{end}}.' "$name" 2>/dev/null); then
      path=${path%.}
    else
      path=''
    fi
    if [[ -z "$path" ]]; then
      printf '%s\n' 'Original workspace is unknown (workspace path label unavailable).'
    else
      exists='no longer exists'
      [[ ! -e "$path" ]] || exists='still exists'
      printf 'Original workspace: %s (%s on this computer).\n' "$path" "$exists"
    fi
    if [[ "$reported" != *" $other_lab "* ]]; then
      reported+="$other_lab "
      if [[ -n "$path" && "$exists" == 'still exists' ]]; then
        printf 'The stop script (labs/%s/down.sh) in the original workspace removes lab %s.\n' "$lab_id" "$other_lab"
      fi
      printf 'If the original lab folder is gone or was moved, run the commands below in order to remove lab %s. They also remove its volumes.\n' "$other_lab"
      printf 'docker --context %q ps -aq --filter %q | while IFS= read -r object; do docker --context %q rm -f -v "$object"; done\n' \
        "$context" "label=research-vault.lab=$other_lab" "$context"
      printf 'docker --context %q network ls -q --filter %q | while IFS= read -r object; do docker --context %q network rm "$object"; done\n' \
        "$context" "label=research-vault.lab=$other_lab" "$context"
      printf 'docker --context %q volume ls -q --filter %q | while IFS= read -r object; do docker --context %q volume rm "$object"; done\n' \
        "$context" "label=research-vault.lab=$other_lab" "$context"
    fi
  done <<< "$listings"
}

show_other_folders
print_plan
preflight
image_record_temp=$(mktemp "$image_record.XXXXXX") || fail "Cannot write the image record $image_record."
printf '%s\n' "$image_record_header" "${distinct_images[@]}" > "$image_record_temp" ||
  fail "Cannot write the image record $image_record."
check_image_record
perl -e 'rename($ARGV[0], $ARGV[1]) or exit 1' "$image_record_temp" "$image_record" ||
  fail "Cannot replace the image record $image_record."
image_record_temp=''

if [[ "$network_mode" != none ]]; then
  pull_status=0
  for image in "${distinct_images[@]}"; do
    if [[ "$image_policy" == local ]]; then
      step='inspect local image'
      if image_check=$(docker_command image inspect "$image" --format '{{.Id}}' 2>&1); then
        continue
      else
        status=$?
        if [[ "$status" != 1 || "$image_check" != *'No such image:'* ]]; then
          printf 'Could not check whether image is available locally: %s\n' "$image" >&2
          exit "$status"
        fi
      fi
    fi
    step='pull image'
    if with_limit "$pull_seconds" docker --context "$context" pull "$image"; then
      continue
    else
      pull_status=$?
      [[ "$image_policy" == latest ]] || exit "$pull_status"
    fi
  done
  if (( pull_status != 0 )); then
    printf "The image choice latest is in force. It comes from %s when present or from the lesson's setting. The local choice uses the image on this machine when available.\n" \
      "$choice_file" >&2
    exit "$pull_status"
  fi
fi
network_args=()
if [[ "$network_mode" != run ]]; then
  network_args+=(--internal)
fi
# Arm cleanup before the first create: the daemon can make an object before the client fails.
creating=1
step='create network'
docker_command network create "${network_args[@]}" --label "$label" "$network_name"
for volume in "${volume_names[@]}"; do
  step='create volume'
  docker_command volume create --label "$label" "$volume"
  volume_label=$(docker_command volume inspect --format '{{index .Labels "research-vault.lab"}}' "$volume")
  [[ "$volume_label" == "${label#*=}" ]] || fail "Volume $volume does not carry the lab's label."
done
for i in "${!container_roles[@]}"; do
  step="start container ${container_roles[i]}"
  start_container "$i"
done
for role in "${container_roles[@]}"; do
  step="check container $role is running"
  running=$(docker_command inspect --format '{{.State.Running}}' "$lab_name-$role" 2>/dev/null)
  [[ "$running" == true ]] || fail "Container is not running: $lab_name-$role"
done
step='prepare containers'
if (( ${#secret_names[@]} > 0 )); then
  # Commands in the containers can read the secrets.
  run_prepare >/dev/null 2>&1
else
  # Drain the rest to preserve the prepare commands' exit statuses.
  run_prepare 2>&1 | { head -c 6000; cat >/dev/null; }
fi
if [[ "$network_mode" == prepare ]]; then
  for role in "${container_roles[@]}"; do
    container=$lab_name-$role
    step="connect container $role to lab network"
    docker_command network connect "$network_name" "$container"
    step="disconnect container $role from bridge"
    docker_command network disconnect bridge "$container"
  done
fi
