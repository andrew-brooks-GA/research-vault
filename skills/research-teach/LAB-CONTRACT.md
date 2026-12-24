# Lab script contract

A lab is an `up` script, a `down` script and an optional `shell` script.
The Docker baseline under `baseline/docker/` is the reference.

Every rule applies to you. **R** follows from how the plugin's runner or export works. **S** follows the Docker baseline. **A** is a project requirement.

1. **R, S.** Put each script in its own file under `labs/<lab id>/`, as the baseline does (the plugin takes a path under `labs/`, `evidence/` or `lessons/files/`), start it with `#!`, make it executable by its owner
   and name it as described in [Labs](LESSON-FORMAT.md#labs).
2. **R.** Write `up` and `down` to run from the workspace root without arguments, with or without a terminal.
   Ask a question only when standard input is a terminal. Otherwise, the scripts must run without an answer or a password ([Lab runs](../../SECURITY.md#lab-runs-teach-serve---labs)).
3. **R.** Keep author settings in the script, as the baseline does in its marked blocks, and rely on `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TMPDIR`, `LANG` and `LC_ALL` when set.
   Declare each learner-supplied name in `env`. Each value must be one line of at least 8 characters or the lesson page refuses to start the lab ([Lab runs](../../SECURITY.md#lab-runs-teach-serve---labs)).
   The learner runs `shell` in a terminal of their own, so it gets that shell's environment and nothing redacts its output. Follow [item 6 on secrets](LONG-BUILD.md#4-build-the-lesson).
4. **R.** End `up` once the lab is ready. Anything that must outlive `up` must run under a daemon or in a process group of its own and must not write to the script's standard output or standard error ([Lab runs](../../SECURITY.md#lab-runs-teach-serve---labs)).
5. **R.** In your scripts, limit the time of each step that can hang and set the lab's `timeout` above the sum of those limits ([Lab runs](../../SECURITY.md#lab-runs-teach-serve---labs)).
6. **R.** Have `up` exit 0 only when the lab is ready and `down` exit 0 only when it has removed the lab ([Lab runs](../../SECURITY.md#lab-runs-teach-serve---labs)).
7. **S.** Have `shell` take no arguments, say how to start the lab and exit nonzero if the lab is down,
   or replace itself with an interactive shell inside the lab if it is running.
   Write lesson commands that work in that shell when entered line by line.
8. **A.** Have `up` print the plan before it pulls an image or creates any of the lab's resources (containers, networks, volumes, clusters, machines).
   Name what it makes and where the tool keeps it,
   whether the lab reaches the internet, shared folders and ports, memory and process limits or their absence,
   any powers beyond those of an ordinary program, and what stays after stop, using the [Docker plan](baseline/docker/up.sh) as a model.
   Where the tool allows it, give the lab only the network access the lesson needs.
9. **S, A.** Before making anything for the lab, have `up` check that the tool answers and
   refuse a second start with a message that names `down`, such as “The lab seems to be started. Run the lab's down script first.”
10. **S, A.** Touch only this lab's resources by naming each with the lab id and a part unique to this workspace copy,
    marking resources where the tool allows it, and shortening the id to fit the limit of the tool.
11. **A, S.** Have `down` remove only what this lab made, work when run twice, on an empty lab or after a failed or timed-out start,
    and end by saying what remains and what it keeps, as [Docker's down script](baseline/docker/down.sh) does.
    The lesson page's Stop button sends signals and runs no script. Reset runs `down`, so `down` must work after a stopped start ([Lab runs](../../SECURITY.md#lab-runs-teach-serve---labs)).
12. **S.** Let `up` download only when a script setting allows it, and name the command that gets a missing image.
13. **S, A.** Put each file the script leaves on the learner's machine in the lab folder with a `.local` suffix and add it to the workspace's `.gitignore`.
    In the plan and `down`'s last lines, name everything the tool keeps elsewhere, including folders and caches.
    Leave files the learner uses for other work, such as `~/.kube/config`, alone.
14. **A.** Keep scripts free of calls to the plugin and name the needed tools in the lab's `cost` line and a `checks` entry.
    Carry what the script needs inside it, or put data files under `lessons/files/`. The export leaves out `.html` and `.htm` files there and copies the rest without the executable bit.
15. **R.** The plugin does not check what a script does. Lint checks the lab manifest, the script pins, the `#!` line and the owner's executable bit.
    With a `lab` block in the binding, it also warns about a script that seems to go around that lab.
    Own scripts are trusted, and an exported lesson tells the reader to read each script before running it.
16. **R.** Write `verify` and checks for the same runner as `up` and `down` and follow [Labs](LESSON-FORMAT.md#labs) and the [skill's author instructions](TASK-AND-LAB.md).
