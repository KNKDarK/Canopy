#!/bin/sh
# Audits recent history: every commit must be authored AND committed solely by the repo owner and
# carry zero Co-Authored-By / AI-attribution trailers.
#   usage:  scripts/check-commit-hygiene.sh [N=5]        owner name: $CANOPY_OWNER (default knkDarK)
OWNER="${CANOPY_OWNER:-knkDarK}"
N="${1:-5}"

git log -n "$N" --pretty=fuller || exit 2
echo "------------------------------------------------------------"

fail=0
forbidden="$(git log -n "$N" --format='%H %B' | grep -inE 'co-?authored-?by[[:space:]]*:|(generated|assisted|created|written)-by[[:space:]]*:|generated (with|by) |🤖')"
if [ -n "$forbidden" ]; then echo "FAIL: forbidden trailer / attribution lines found:"; echo "$forbidden"; fail=1; else echo "OK: zero Co-Authored-By or AI-attribution lines in the last $N commit(s)"; fi

strangers="$(git log -n "$N" --format='%an%n%cn' | sort -u | grep -vxF "$OWNER")"
if [ -n "$strangers" ]; then echo "FAIL: author/committer other than $OWNER:"; echo "$strangers"; fail=1; else echo "OK: every author and committer is $OWNER"; fi

exit $fail
