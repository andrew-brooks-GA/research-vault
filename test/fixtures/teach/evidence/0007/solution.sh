#!/usr/bin/env bash
set -eu
printf '48\n' > teach-0007/prediction.txt
node -e 'const fx = (input) => input * 6; console.log(fx(8))' > teach-0007/output.txt
