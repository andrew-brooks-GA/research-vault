# Lab script contract

A lab is an `up` script, a `down` script and an optional `shell` script.
A course may add a stand-in for a tool that runs in the lab (rule 17).
The baselines under `baseline/docker/`, `baseline/kind/` and `baseline/lima/` are the reference.

Every rule applies to you. **R** follows from how the plugin's runner, terminal or export works. **S** follows the Docker and kind baselines. **A** is a project requirement.

1. **R.** Put each script in its own file under `labs/<lab id>/`, start it with `#!`, make it executable by its owner
   and name it as described in [Labs](LESSON-FORMAT.md#labs).
2. **R.** Write `up` and `down` to run from the workspace root without arguments, with or without a terminal.
   Ask a question only when standard input is a terminal. Otherwise, the scripts must run without an answer or a password ([Lab runs](../../SECURITY.md#lab-runs-teach-serve---labs)).
3. **R.** Keep author settings in the script, as the baselines do in their marked blocks, and rely on `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TMPDIR`, `LANG` and `LC_ALL` when set.
   Declare each learner-supplied name in `env`. Each value must be one line of at least 8 characters or the lesson page refuses to start the lab ([Lab runs](../../SECURITY.md#lab-runs-teach-serve---labs)).
   In `shell`, use the provided `TERM` and allow for names starting with `CLAUDE` to be absent ([Terminal](../../SECURITY.md#terminal-teach-serve---terminal)).
   The terminal stream is not redacted. Follow [item 6 on secrets](SKILL.md#4-build-the-lesson).
4. **R.** End `up` once the lab is ready. Anything that must outlive `up` must run under a daemon or in a process group of its own and must not write to the script's standard output or standard error ([Lab runs](../../SECURITY.md#lab-runs-teach-serve---labs)).
5. **R.** In your scripts, limit the time of each step that can hang and set the lab's `timeout` above the sum of those limits ([Lab runs](../../SECURITY.md#lab-runs-teach-serve---labs)).
6. **R.** Have `up` exit 0 only when the lab is ready and `down` exit 0 only when it has removed the lab ([Lab runs](../../SECURITY.md#lab-runs-teach-serve---labs)).
7. **R, S.** Have `shell` take no arguments, say how to start the lab and exit nonzero if the lab is down,
   or replace itself with an interactive shell inside the lab if it is running.
   Write lesson commands that work in that shell when entered line by line ([Terminal](../../SECURITY.md#terminal-teach-serve---terminal)).
8. **A.** Have `up` print the plan before it pulls an image or creates any of the lab's resources (containers, networks, volumes, clusters, machines).
   Name what it makes and where the tool keeps it,
   whether the lab reaches the internet, shared folders and ports, memory and process limits or their absence,
   any powers beyond those of an ordinary program, and what stays after stop, using the [Docker plan](baseline/docker/up.sh) as a model.
   Where the tool allows it, give the lab only the network access the lesson needs.
9. **S, A.** Before making anything for the lab, have `up` check that the tool answers and
   refuse a second start with a message that names `down`, such as “The lab seems to be started. Run the lab's down script first.”
10. **S.** Touch only this lab's resources by naming each with the lab id and a part unique to this workspace copy,
    marking resources where the tool allows it, and shortening the id to fit the limit of the tool or baseline (the kind baseline limits its lab name to at most 49 characters).
11. **A, S.** Have `down` remove only what this lab made, work when run twice, on an empty lab or after a failed or timed-out start,
    and end by saying what remains and what it keeps, as [Docker's down script](baseline/docker/down.sh) does.
    The lesson page's Stop button sends signals and runs no script. Reset runs `down`, so `down` must work after a stopped start ([Lab runs](../../SECURITY.md#lab-runs-teach-serve---labs)).
12. **S.** Let `up` download only when a script setting allows it, and name the command that gets a missing image.
13. **S, A.** Put each file the script leaves on the learner's machine in the lab folder with a `.local` suffix and add it to the workspace's `.gitignore`.
    In the plan and `down`'s last lines, name everything the tool keeps elsewhere, including folders and caches.
    Leave files the learner uses for other work, such as `~/.kube/config`, alone.
14. **A.** Except for the checked-task verify wrapper described in LESSON-FORMAT.md, keep scripts free of calls to the plugin and name the needed tools in the lab's `cost` line and a `checks` entry.
    For format 1, carry what the script needs inside it, or put data files under `lessons/files/`. The export leaves out `.html` and `.htm` files there and copies the rest without the executable bit.
15. **R.** The plugin does not check what a script does. Lint checks the lab manifest and script pins.
    Own scripts are trusted, and an exported lesson tells the reader to read each script before running it.
16. **R.** Write `verify` and checks for the same runner as `up` and `down` and follow [Labs](LESSON-FORMAT.md#labs) and the [skill's author instructions](SKILL.md#3-knowledge-comes-from-the-vault-or-the-probe-never-memory).
    Format 2 verify declares `checkerVersion: 2` and an explicit contained `requirements` file in `labs/labs.json`. Checked-task labs name the task's requirements; generic labs may name their own. Print `ok <id>` or `FAIL <id>: {"diagnosis":"...","hint":"..."}` under the exact grammar and exit rules in LESSON-FORMAT.md. Use `./check --machine N` in a checked-task wrapper. Exit 0 without all valid results is not a pass. Diagnosis always prints; hints follow policy. Store current hashed failure captures in `evidence/NNNN/verify-failures.json`; lint reports `LAB_VERIFY_DIAGNOSIS` without executing scripts. The runner parses before reporting a pass and retains redaction and output limits. Format 1 labs retain their path.
17. **S, A.** Put a stand-in for a tool that runs in the lab in the workspace root under the tool's name, as the Docker baseline's [tool.sh](baseline/docker/tool.sh) is installed.
    The learner runs it from inside the course folder with the tool's own arguments, like `./check`, so rules 1 and 2 do not apply to it and it is not in `labs/labs.json`.
    Have it send only the folders the command line names, refuse a path outside the workspace, say how to start the lab and exit nonzero when the lab is down,
    touch only this lab's container (rule 10), and pass the tool's output and exit code through.


## Standalone format 2 tasks

Checked tasks and checked projects use the per-task `evidence/NNNN/export.json` schema in [LESSON-FORMAT.md](LESSON-FORMAT.md#format-2-standalone-export). Declare check, setup, root executable tool stand-ins, and every transitive file dependency with its SHA-256 and owner executable bit. Include solution files only when a shipped script needs them. Do not declare probe logs or learner state. Lint reports `TASK_EXPORT_INVALID`; it checks declarations without executing a script. Dynamic dependency completeness needs source review and a run from a copy without the plugin.

The portable wrappers resolve their own folder and reuse the plugin's checker parser, reporter, attempt grading and process-group limits. Protocol 2 failures always show diagnosis; the hint policy only controls hints. Standalone results go to the copy's `attempts/` as version 2 results files. Copied lab verify wrappers can use `./check --machine N`, which returns protocol 2 lines without recording an attempt. Scripts still run with the receiver's permissions, and their external tools must be installed. No static page can observe the shell automatically.
