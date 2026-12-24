# Help an author write a profile

Read this only when a person asks for help writing a profile. Work toward a draft mission and keep it as a vault snippet as `MISSION-FORMAT.md` says. Use no word of this skill without a plain gloss.

With a document, anything that says what a learner should be able to do, capture it as a source first with its text stored. For a document on disk, run `capture --type source --title <title> --url file://<absolute path> --content-file <path> --store-body --ack-data-egress`. Say that the address of such a source is a path on the machine that captured it, and that in the one trial `refresh` answered `unreachable` for it, with `refused non-https url: file://`. In one probe the entry kept its stored text after the file was removed. Propose a draft from it, and say that more documents can be given.

Ask one item in each turn through the host's question dialog when one exists. The dialog can hide every message sent before it, so each question carries inside itself what the author needs to answer it; on a host with no dialog, the same message does. With a document, that is the part of it the item rests on and what you propose from it, or that it gave nothing for this item. Beside what its item says, the question holds:

- Item 1: that a profile is a draft a learner starts from and can change.
- Items 2 to 4: the answers so far that the item builds on.
- Item 6: what a path is, the success lines and the Out of scope list.
- The last question: the whole draft, the path included, with what you added marked as yours. When that is too long for the dialog, shorten or split it as `LEARNER-INTERVIEW.md` says for a question over the length limit; a change asked in any of its questions means asking all of them again.

1. Who is the profile for?
2. What changes for a learner who has this, in your words?
3. What must a learner be able to do at the end? Ask for things a person could watch.
4. What is out of scope?
5. Which options should it set? Name each option in the table in `MISSION-FORMAT.md` in plain words with its values, since the author cannot see the table. Say that a profile never sets what a learner knows, where a learner can do a task, or whether the lessons are short, and what a short course does with each option (the table's last column).
6. Should it come with a path? If so, ask for its lessons in order, written with every term taken as new. The author gives the lesson titles in order. Write each line's `terms:`, `tool:` and `after:` values and the `Project:` lines that `PATH-FORMAT.md` asks for; plan a review only when the author asks. Say that a short course drops both kinds of line unless its learner asks for one. A lesson that teaches both terms and a tool becomes two lines.

Write the answer to "who is it for" as the first sentence of `## Why`, with the reason after it.

Before the item on what a learner must be able to do, search the vault as `LEARNER-INTERVIEW.md`, item 2 does. When entries come back, offer their subjects. When none comes back, ask the item with no options and do not offer to capture a page. Never ask the author what a learner knows.

Last, ask the author to confirm the whole draft or change it, and ask again in the same way after a change. The question also says what happens after a yes: you check and capture the profile as `MISSION-FORMAT.md` says and give the author the entry's id, and a learner starts from it by asking this skill for a profile and can adjust any part of it. An author who wants one fixed course builds the workspace and exports it.
