# Plan for lesson 0007

## Win
Run fx on a new input and check the prediction.

## Fact
fx multiplies its input by six.

## Claims
- The check rejects a fresh task scope.
- The check accepts the prediction and output after the solution runs.
- The check rejects the task again after setup resets the scope.

## Probe
From the workspace root, `evidence/0007/run.sh` runs setup, `./check --dry-run --hints 7`, solution, check, setup, and check. It succeeds when the check codes are 1, 0, and 1.

## Task
Run `evidence/0007/setup.sh` first, save the predicted and observed values of fx(8), then run `./check 7`.

## Elements
- held: a function takes an input and returns an output (Floor).
- new: save the prediction and the observed result for a program to check.

## Result

```text
$ evidence/0007/setup.sh
exit 0
$ ./check --dry-run --hints 7
check: evidence/0007/check.sh
FAIL prediction: The file teach-0007/prediction.txt contains the predicted value of fx for input 8.
  hint: multiply 8 by six and save that number in prediction.txt
  read: 0007-task-fx.html
not reached output: The file teach-0007/output.txt contains the output of running fx on 8.
exit 1
$ evidence/0007/solution.sh
exit 0
$ ./check --dry-run --hints 7
check: evidence/0007/check.sh
ok prediction: The file teach-0007/prediction.txt contains the predicted value of fx for input 8.
ok output: The file teach-0007/output.txt contains the output of running fx on 8.
exit 0
$ evidence/0007/setup.sh
exit 0
$ ./check --dry-run --hints 7
check: evidence/0007/check.sh
FAIL prediction: The file teach-0007/prediction.txt contains the predicted value of fx for input 8.
  hint: multiply 8 by six and save that number in prediction.txt
  read: 0007-task-fx.html
not reached output: The file teach-0007/output.txt contains the output of running fx on 8.
exit 1
```

## Inventory
- I1 | 2026-01-01-fx-doc | fact | fx reads an integer and prints a value. | here
- I2 | 2026-01-01-fx-experiment | fact | Run with 7, fx printed 42. | held: 0001-good
