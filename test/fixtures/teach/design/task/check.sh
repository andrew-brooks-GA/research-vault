#!/bin/sh
if [ "$(cat answer.txt 2>/dev/null)" = 42 ]; then
  printf 'ok saved\n'
else
  printf '%s\n' 'FAIL saved: {"diagnosis":"Expected answer.txt to contain 42; its content differs or the file is missing.","hint":"Compare your saved value with the multiplication result."}'
  exit 1
fi
