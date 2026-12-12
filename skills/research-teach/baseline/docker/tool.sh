#!/usr/bin/env bash
# The course's stand-in for a tool that runs in the lab. Copy it to the course folder's root under the
# tool's name (./odin, ./go). The learner runs it from inside the course folder with the tool's own
# arguments. It sends each folder named on the command line (or the folder of a named file) into the
# running lab container, runs the real tool there from the matching folder with the same arguments,
# and passes its output and exit code through.

set +x +v
set +u
set +C +a +k
shopt -u nocasematch
set -eo pipefail

# Settings. In a lesson, edit this block.
tool=example # The real tool's command inside the lab. Name the copy of this script the same.
lab_id=example # The lab's folder name under labs/, as in its up.sh.
container_role=main # The role of the container that has the tool.
lab_folder=/course # Where the copy of the learner's folders goes inside the container. It is removed and made again on every call.
# End settings.

export LC_ALL=C
unset CDPATH

fail() {
  printf '%s\n' "$1" >&2
  exit 1
}

[[ "$tool" =~ ^[A-Za-z0-9._-]+$ && "$lab_id" =~ ^[a-z][a-z0-9-]{0,39}$ && "$container_role" =~ ^[a-z][a-z0-9-]*$ ]] ||
  fail 'The tool, lab_id or container_role setting of this script is not a plain name.'
[[ "$lab_folder" =~ ^(/[A-Za-z0-9_-][A-Za-z0-9._-]*)+$ ]] ||
  fail 'The lab_folder setting of this script must be an absolute folder path inside the container, and not /.'

here=$(pwd -P)
script_parent=.
if [[ "$0" == */* ]]; then
  script_parent=${0%/*}
fi
cd -P -- "${script_parent:-/}"
workspace=$PWD
cd -- "$here"
[[ -d "$workspace/labs/$lab_id" ]] ||
  fail "Copy this script to the root of a course folder that has labs/$lab_id/, under the name $tool."

[[ "$here/" == "$workspace"/* ]] || fail "./$tool: run this command from inside the course folder."

# The folders to send: each argument that names a folder, or the folder of a file it names.
# Any other argument (a subcommand, an option) goes to the tool unread.
folders=()
for argument in "$@"; do
  if [[ -d "$argument" ]]; then
    folder=$argument
  elif [[ -f "$argument" && "$argument" == */* ]]; then
    folder=${argument%/*}
  elif [[ -f "$argument" ]]; then
    folder=.
  else
    continue
  fi
  folder=$(cd -P -- "${folder:-/}" && pwd)
  [[ "$folder" == "$workspace"/* ]] ||
    fail "./$tool: $argument is not below the course folder, so it is not sent to the lab. Name a folder inside the course folder, such as teach-0001."
  folders+=("${folder#"$workspace"/}")
done

# The container's name is the one the baseline up.sh gives it.
checksum=$(printf '%s' "$workspace" | cksum)
container=$lab_id-${checksum%% *}-$container_role
if ! running=$(docker inspect --format '{{.State.Running}}' "$container" 2>/dev/null) ||
  [[ "$running" != true ]]; then
  fail "./$tool: the lab is not running, so there is no $tool to run. Start it with the Run button of the lab on the lesson's page, or run labs/$lab_id/up.sh from the course folder."
fi

# ponytail: the lab copy is replaced whole on every call; send only changes if folders grow large.
# What the tool writes (a built program) stays in the lab copy and is gone on the next call.
inside=$lab_folder${here#"$workspace"}
docker exec "$container" sh -c 'rm -rf -- "$1" && mkdir -p -- "$2"' sh "$lab_folder" "$inside"
if (( ${#folders[@]} > 0 )); then
  tar -C "$workspace" -cf - -- "${folders[@]}" | docker exec -i "$container" tar -C "$lab_folder" -xf -
fi
exec docker exec -i --workdir "$inside" "$container" "$tool" "$@"
