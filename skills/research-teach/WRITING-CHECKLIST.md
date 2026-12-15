# Writing checklist

This is an author aid, not a gate input. It adds no new requirement. Each item serves an existing rule. The examples are made up.

## 1. Author voice on the page

Rule: [lesson-reader check 8, "Register"](../../agents/lesson-reader.md). Speak to the learner about the subject.

Fault: "The experiment confirms that the saved list survives closing the app."
Repair: "Save the list to keep it when you close the app."

## 2. A term before its definition

Rule: [lesson-reader check 3, "Terms"](../../agents/lesson-reader.md). Define each term the learner does not know (lesson-reader check L03) where it first appears or earlier.

Fault: "Choose a delimiter. A delimiter separates fields."
Repair: "A delimiter is a character that separates fields. Choose a comma as the delimiter."

## 3. A fact with no reason or consequence

Rule: [lesson-reader check 4, "Why"](../../agents/lesson-reader.md). Explain what the fact changes for the learner.

Fault: "Each list has a name."
Repair: "Each list has a name so you can find it again."

## 4. One fact explained twice

Rule: [lesson-reader check 2, "Thread"](../../agents/lesson-reader.md). Give the fact one main explanation.

Fault: "Saving keeps the list after you close the app." Later: "A saved list remains when the app closes."
Repair: Keep the first explanation. Remove the later retelling.

## 5. New material after the task

Rule: [DESIGN-CHECKLIST.md, "V07. Keep needed detail. Cut only unrelated material"](DESIGN-CHECKLIST.md#v07-keep-needed-detail-cut-only-unrelated-material). Put needed instruction before use. A debrief may explain what the learner saw afterward.

Fault: "Task: Sort the list by priority." After the task: "Smaller priority numbers come first."
Repair: Before the task, write: "Smaller priority numbers come first." Then ask the learner to sort the list.

## 6. A quiz item about a source and not the subject

Rule: [lesson-reader check 6, "Quiz"](../../agents/lesson-reader.md). Ask about the idea taught on the page.

Fault: "Which guide describes sorting by date?"
Repair: "You need the earliest date first. Which date order should you choose?"

## 7. A rule contradicted by a later example

Rule: [lesson-reader check 9, "Contradictions"](../../agents/lesson-reader.md). Check the rule and its example together.

Fault: "Smaller priority numbers come first." Later: "Priority 8 comes before priority 2."
Repair: "Priority 2 comes before priority 8."

## 8. A general claim from one probed case

Rule: [claims-reviewer, "Automatic `exceeds-evidence`"](../../agents/claims-reviewer.md). One probed instance does not support a general claim.

Fault: One list with three entries was probed. The page says: "Lists of any size sort instantly."
Repair: Remove "of any size" and "instantly". State only the supported result: "Sorting this three-entry list puts the earliest date first."

## 9. Setup not named before the first step

Rule: [lesson-reader check 10, "Before the first step"](../../agents/lesson-reader.md). Name what must be installed or running before it is needed.

Fault: "Step 1: Send the list to the server." Later: "The server must be running."
Repair: Before step 1, write: "Start the list server. Keep it running while you send the list."

## 10. One word in two meanings

Rule: [lesson-reader check 11, "Meaning for the learner"](../../agents/lesson-reader.md). Make each meaning clear where it first appears.

Fault: "A record is one saved row." Later: "Play the record."
Repair: "A record is one saved row." Later: "Play the audio recording."
