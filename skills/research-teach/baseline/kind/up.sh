#!/usr/bin/env bash

set +x +v
set +u
set +C +a +k
shopt -u nocasematch
set -eo pipefail

# Settings.
lab_id=example # Match the enclosing labs/<lab id>/ folder.
node_image=kindest/node:v1.36.1@sha256:3489c7674813ba5d8b1a9977baea8a6e553784dab7b84759d1014dbd78f7ebd5
image_policy=local # Set to pull to download a missing image.
pull_seconds=600
memory_mib=4096
wait_seconds=120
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

(( ${#lab_name} <= 49 )) || fail 'The lab name must be at most 49 characters.'
repository_part='[a-z0-9]+(([._]|__|-+)[a-z0-9]+)*'
registry='([A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?|\[[0-9A-Fa-f:]+\])(:[0-9]+)?'
[[ "$node_image" =~ ^($registry/)?($repository_part/)*$repository_part:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}@sha256:[a-f0-9]{64}$ ]] ||
  fail 'Set the node image by name with a tag and SHA-256 digest.'
[[ "$image_policy" == local || "$image_policy" == pull ]] || fail 'Image policy must be local or pull.'
check_number() {
  local value=$1 minimum=$2 maximum=$3 message=$4
  [[ "$value" =~ ^[0-9]{1,9}$ ]] && (( 10#$value >= minimum && 10#$value <= maximum )) ||
    fail "$message"
}
check_number "$pull_seconds" 1 7200 'Pull time limit must be a whole number from 1 to 7200 seconds.'
check_number "$wait_seconds" 1 7200 'Node wait must be a whole number from 1 to 7200 seconds.'
check_number "$memory_mib" 6 999999999 'Memory must be a whole number from 6 to 999999999 MiB.'
pull_seconds=$((10#$pull_seconds))
wait_seconds=$((10#$wait_seconds))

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

started="The lab seems to be started. Run the lab's down script first."
clusters=$(docker_command ps -aq --filter "label=io.x-k8s.kind.cluster=$lab_name") ||
  fail 'Cannot check for an existing kind cluster.'
named_networks=$(docker_command network ls -q --filter "name=^$network_name$") ||
  fail 'Cannot check for an existing lab network.'
labelled_networks=$(docker_command network ls -q --filter "label=$label") ||
  fail 'Cannot check for a labelled lab network.'
[[ -z "$clusters$named_networks$labelled_networks" && ! -e "$kubeconfig" && ! -L "$kubeconfig" ]] ||
  fail "$started"

printf '%s\n' 'The node is a privileged Docker container. Treat the node and its shell as root on this machine.' \
  'Use cluster labs only with lessons whose authors you trust.' \
  'Pods have reached the internet and listeners on host bridge addresses in an earlier probe. Access to the local network was not measured.' \
  'Expect the node to fetch pod images it does not have from a registry.'
printf 'The start script sets the memory limit to %s MiB after the node is ready. There is no process limit.\n' "$memory_mib"
node=$lab_name-control-plane
printf 'Docker context: %s\nLab label: %s\nCluster: %s\nNode container: %s\nNetwork: %s\nKubeconfig file: %s\n' \
  "$context" "$label" "$lab_name" "$node" "$network_name" "$kubeconfig"
printf '%s\n' "The node mounts the host's /lib/modules read-only and publishes the Kubernetes API on 127.0.0.1."
printf 'Node image: %s\n' "$node_image"
printf 'Image policy: %s\n' "$image_policy"
printf '%s\n' 'The stop script removes no image.'

image_is_local() {
  local image_check status
  if image_check=$(docker_command image inspect --format '{{.Id}}' -- "$node_image" 2>&1); then
    return 0
  else
    status=$?
  fi
  if [[ "$status" != 1 || "$image_check" != *'No such image:'* ]]; then
    printf 'Could not check whether image is available locally: %s\n' "$node_image" >&2
    exit "$status"
  fi
  return 1
}

if ! image_is_local; then
  if [[ "$image_policy" == local ]]; then
    printf -v pull_command 'docker pull %q' "$node_image"
    fail "Image is not available locally. Run $pull_command to get it."
  fi
  with_limit "$pull_seconds" docker --context "$context" pull "$node_image" ||
    fail 'Could not pull the node image.'
  image_is_local || fail 'The node image is still unavailable locally.'
fi

step='reserve the lab kubeconfig'
own_config=0
creating_network=0
creating_cluster=0
finish_start() {
  local status=$?
  trap '' TERM INT HUP
  if (( status != 0 && own_config )); then
    printf 'Failed step: %s\n' "$step" >&2
    if (( creating_cluster )); then
      kind_command 60 delete cluster || printf '%s\n' 'Could not remove the kind cluster.' >&2
    fi
    if (( creating_network )); then
      remove_networks || printf '%s\n' 'Could not remove the lab network.' >&2
    fi
    rm -f -- "$kubeconfig"
  fi
  exit "$status"
}
trap finish_start EXIT

# Reserve the lab with its kubeconfig, deferring signals until ownership is known.
interrupted=0
trap 'interrupted=143' TERM
trap 'interrupted=130' INT
trap 'interrupted=129' HUP
umask 077
(trap '' TERM INT HUP; set -C; : > "$kubeconfig") 2>/dev/null || fail "$started"
own_config=1
trap 'exit 143' TERM
trap 'exit 130' INT
trap 'exit 129' HUP
(( interrupted == 0 )) || exit "$interrupted"

step='create the lab network'
creating_network=1
docker_command network create --label "$label" "$network_name" >/dev/null
step='create the kind cluster'
creating_cluster=1
KIND_EXPERIMENTAL_DOCKER_NETWORK="$network_name" kind_command 60 create cluster --image "$node_image" --retain
step='wait for the node to be Ready'
with_limit "$wait_seconds" docker --context "$context" exec "$node" kubectl \
  --kubeconfig /etc/kubernetes/admin.conf wait --for=condition=Ready --timeout="${wait_seconds}s" "node/$node"
step='set the node memory limit'
docker_command update --memory "${memory_mib}m" --memory-swap "${memory_mib}m" "$node" >/dev/null

printf 'Cluster %s is Ready.\nKubeconfig: %s\nTo stop, run labs/%s/down.sh from the workspace.\n' \
  "$lab_name" "$kubeconfig" "$lab_id"
