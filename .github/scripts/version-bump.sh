#!/usr/bin/env bash
# Version numbers for the production deploy (.github/workflows/deploy-prod.yml).
#
#   version-bump.sh next   set package.json and package-lock.json to the next patch version
#   version-bump.sh push   commit that version onto the remote branch
#
# A deploy checks out the commit that started it. A merge that lands while the
# deploy runs moves the branch ahead of that commit, so:
#   - `push` does not push from the checkout (the remote rejects that as not
#     fast-forward, which failed a successful deploy on 2026-12-09). It writes
#     the version onto the branch as it is now and tries again when another
#     push got in between.
#   - `next` counts on from the branch's version when that is ahead of the
#     checkout's, so the deploy of the later merge does not reuse the number
#     the earlier deploy just took.
#
# Environment (defaults are what the workflow needs; tests override them):
#   VERSION_BUMP_REMOTE=origin  VERSION_BUMP_BRANCH=master
#   VERSION_BUMP_ATTEMPTS=5     VERSION_BUMP_RETRY_SECONDS=3
set -euo pipefail

REMOTE="${VERSION_BUMP_REMOTE:-origin}"
BRANCH="${VERSION_BUMP_BRANCH:-master}"
ATTEMPTS="${VERSION_BUMP_ATTEMPTS:-5}"
RETRY_SECONDS="${VERSION_BUMP_RETRY_SECONDS:-3}"

local_version() {
  node -p "require('./package.json').version"
}

# Fetches the branch and prints the version of its package.json.
remote_version() {
  git fetch --quiet "$REMOTE" "$BRANCH" || return 1
  git show FETCH_HEAD:package.json \
    | node -e "process.stdout.write(JSON.parse(require('fs').readFileSync(0, 'utf8')).version)"
}

# is_newer A B: true when version A is higher than version B (x.y.z).
is_newer() {
  node -e '
    const [a, b] = process.argv.slice(1).map(v => v.split(".").map(Number));
    for (let i = 0; i < 3; i += 1) {
      if (a[i] !== b[i]) process.exit(a[i] > b[i] ? 0 : 1);
    }
    process.exit(1);
  ' "$1" "$2"
}

set_version() {
  npm version "$1" --no-git-tag-version --allow-same-version > /dev/null
}

next() {
  local base remote
  base=$(local_version)
  if remote=$(remote_version); then
    if is_newer "$remote" "$base"; then
      echo "$BRANCH is at $remote, the checkout at $base: counting on from $remote"
      base="$remote"
    fi
  else
    # Numbering is not worth a failed deploy.
    echo "::warning::Could not read the version on $REMOTE/$BRANCH; counting on from the checkout ($base)"
  fi
  set_version "$base"
  npm version patch --no-git-tag-version > /dev/null
  echo "Bumped to $(local_version)"
}

push() {
  local version remote attempt commit
  version=$(local_version)
  # Not `local`: the EXIT trap runs after this function has returned.
  BUMP_TREE=$(mktemp -d)
  trap 'git worktree remove --force "$BUMP_TREE/branch" > /dev/null 2>&1 || true; rm -rf "$BUMP_TREE"' EXIT

  for attempt in $(seq 1 "$ATTEMPTS"); do
    if [ "$attempt" -gt 1 ]; then
      sleep "$RETRY_SECONDS"
    fi

    if ! remote=$(remote_version); then
      echo "::warning::Could not read the version on $REMOTE/$BRANCH (attempt $attempt of $ATTEMPTS)"
      continue
    fi
    if ! is_newer "$version" "$remote"; then
      echo "$REMOTE/$BRANCH is already at $remote; no bump to push for $version"
      return 0
    fi

    # A second working tree on the branch as it is now. The checkout itself
    # holds the deploy's build and can be one or more commits behind.
    git worktree remove --force "$BUMP_TREE/branch" > /dev/null 2>&1 || true
    git worktree add --quiet --detach "$BUMP_TREE/branch" FETCH_HEAD
    (
      cd "$BUMP_TREE/branch"
      set_version "$version"
      git add package.json package-lock.json
      git commit --quiet -m "chore: bump version to $version [skip ci]"
    )
    # Pushed from the checkout, not from the second working tree: the
    # credentials actions/checkout stores are configured for the checkout.
    commit=$(git -C "$BUMP_TREE/branch" rev-parse HEAD)
    if git push --quiet "$REMOTE" "$commit:refs/heads/$BRANCH"; then
      echo "Pushed the bump to $version onto $REMOTE/$BRANCH (${commit:0:7}, attempt $attempt)"
      return 0
    fi
    echo "::warning::Push of the bump to $version was rejected (attempt $attempt of $ATTEMPTS)"
  done

  echo "::error::Could not push the bump to $version onto $REMOTE/$BRANCH after $ATTEMPTS attempts. The deploy itself is live; set the version on $BRANCH by hand."
  return 1
}

case "${1:-}" in
  next) next ;;
  push) push ;;
  *)
    echo "usage: version-bump.sh next|push" >&2
    exit 2
    ;;
esac
