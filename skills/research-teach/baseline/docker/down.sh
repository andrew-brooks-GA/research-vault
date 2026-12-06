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
lab_id=${script_folder##*/}
labs_folder=${script_folder%/*}
[[ "$lab_id" =~ ^[a-z][a-z0-9-]{0,39}$ && ${labs_folder##*/} == labs ]] ||
  fail "$layout_error"
cd -P -- ../.. || fail "$layout_error"
workspace=$PWD
checksum=$(printf '%s' "$workspace" | cksum)
lab_name=$lab_id-${checksum%% *}
label=research-vault.lab=$lab_name

lock_folder=$script_folder/.start.lock
if [[ -d "$lock_folder" ]]; then
  printf 'A start lock folder exists at %s. If it is stale, delete it to let the lab start again.\n' "$lock_folder"
fi

context=$(with_limit 60 docker context show) || fail 'Cannot read the Docker context.'
[[ -n "$context" ]] || fail 'Cannot read the Docker context.'
daemon=$(docker_command info --format '{{.Name}}') || fail 'The Docker daemon did not answer.'
printf 'Docker target: context %s, daemon %s\n' "$context" "$daemon"

list_containers() {
  docker_command ps -aq --filter "label=$label"
}

list_networks() {
  docker_command network ls -q --filter "label=$label"
}

list_volumes() {
  docker_command volume ls -q --filter "label=$label"
}

remove_listed() {
  local objects=$1 id status=0
  shift
  while IFS= read -r id; do
    if [[ -n "$id" ]]; then
      docker_command "$@" "$id" || status=1
    fi
  done <<< "$objects"
  return "$status"
}

show_remaining() {
  local kind=$1 list=$2 objects
  objects=$("$list") || return 1
  printf 'Remaining %s with %s: %s\n' "$kind" "$label" "${objects:-none}"
  [[ -z "$objects" ]]
}

remember_image() {
  local image=$1 known_image
  for known_image in "${images[@]}"; do
    [[ "$known_image" != "$image" ]] || return 0
  done
  images+=("$image")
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

status=0
images=()
no_containers=0
if containers=$(list_containers); then
  if [[ -z "$containers" ]]; then
    no_containers=1
  fi
  while IFS= read -r id; do
    if [[ -z "$id" ]]; then
      continue
    fi
    if image=$(docker_command inspect --format '{{.Image}}{{"\t"}}{{.Config.Image}}' "$id" 2>/dev/null) &&
      [[ "$image" == ?*$'\t'?* ]]; then
      remember_image "$image"
    else
      printf 'Could not identify the image for container %s.\n' "$id" >&2
      status=1
    fi
  done <<< "$containers"
  remove_listed "$containers" rm -f -v || status=1
else
  status=1
fi
if networks=$(list_networks); then
  remove_listed "$networks" network rm || status=1
else
  status=1
fi
if volumes=$(list_volumes); then
  remove_listed "$volumes" volume rm || status=1
else
  status=1
fi

show_remaining containers list_containers || status=1
show_remaining networks list_networks || status=1
show_remaining volumes list_volumes || status=1

if (( no_containers )); then
  image_record=$script_folder/lab-images.local
  image_record_header='# research-vault lab images v1'
  if [[ ! -e "$image_record" && ! -L "$image_record" ]]; then
    printf 'Image record is absent: %s\n' "$image_record"
  elif [[ -f "$image_record" && ! -L "$image_record" ]] &&
    recorded_images=$(perl -MFcntl=O_RDONLY,O_NOFOLLOW,O_NONBLOCK -e '
      my ($path, $marker) = @ARGV;
      sysopen(my $file, $path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK) or exit 1;
      exit 1 unless -f $file;
      read($file, my $header, length($marker) + 1) or exit 1;
      exit 1 unless $header eq "$marker\n" || $header eq $marker;
      while (<$file>) {
        chomp;
        print "$_\n" if m{\A[A-Za-z0-9._/:\@-]{1,255}\z};
      }
    ' "$image_record" "$image_record_header"); then
    while IFS= read -r image_name; do
      [[ -z "$image_name" ]] || remember_image "$image_name"
    done <<< "$recorded_images"
  else
    printf 'Image record is unrecognised: %s\n' "$image_record"
  fi
  if (( ${#images[@]} == 0 )); then
    printf '%s\n' 'No image is known.'
  fi
fi
for image in "${images[@]}"; do
  IFS=$'\t' read -r image_id image_name <<< "$image"
  if (( no_containers )); then
    image_name=$image
  fi
  if details=$(docker_command image inspect --format '{{.Id}}{{"\t"}}{{.Size}}' -- "$image_id" 2>/dev/null); then
    IFS=$'\t' read -r image_id size <<< "$details"
    printf 'Image kept: %s (%s, %s bytes)\n' "$image_name" "$image_id" "$size"
  else
    printf 'Image is not on this machine: %s\n' "$image_name"
  fi
done
show_other_folders
exit "$status"
