#!/usr/bin/env bash
if [ -f teach-0007/prediction.txt ] && [ "$(cat teach-0007/prediction.txt)" = 48 ]; then
  echo 'ok prediction'
else
  echo 'FAIL prediction: multiply 8 by six and save that number in prediction.txt'
  exit 1
fi
if [ -f teach-0007/output.txt ] && [ "$(cat teach-0007/output.txt)" = 48 ]; then
  echo 'ok output'
else
  echo 'FAIL output: save the line printed by fx for input 8 in output.txt'
  exit 1
fi
