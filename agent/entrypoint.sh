#!/usr/bin/env bash
# Workshop runs each step of an agent run in its own container on the run's volume (/work).
# Git credentials only ever exist in `prepare` and `publish`; the container running Claude has none. An agent
# on a task gets a GitHub token for issues, pull requests and Actions, in $GITHUB_TOKEN_FILE (see the `gh` wrapper).
set -euo pipefail
cd "${WORKSHOP_DIR:-/work}"

case "${1:-}" in
  prepare)
    # REPO_URL carries a short-lived read token. It's only ever passed on the command line: the
    # remote is the clean URL, so nothing on the volume (which the Claude step mounts) holds it.
    if [ ! -d repo/.git ]; then
      git init -q repo
      git -C repo remote add origin "$CLEAN_URL"
    fi
    cd repo
    git fetch --prune "$REPO_URL" "+refs/heads/*:refs/remotes/origin/*"
    rm -f .git/FETCH_HEAD
    git config user.name "$GIT_NAME"
    git config user.email "$GIT_EMAIL"
    # Pick up fixes pushed to the base since the branch started. A conflict is left for the Merge agent.
    merge_base() {
      if [ -n "${MERGE_BASE:-}" ] && ! git merge -q --no-edit "origin/$BASE_BRANCH"; then
        git merge --abort
        echo "origin/$BASE_BRANCH conflicts with $BRANCH; carrying on without it."
      fi
    }
    if [ -n "${HEAD_REF:-}" ]; then
      # Someone else's pull request: its head, from the base repository (this works for forks too), and only if
      # it is the commit the owner approved.
      git fetch -q "$REPO_URL" "+$HEAD_REF:refs/workshop/head"
      rm -f .git/FETCH_HEAD
      head=$(git rev-parse refs/workshop/head)
      if [ "$head" != "${APPROVED_SHA:-}" ]; then
        echo "The pull request's head is $head, not the approved ${APPROVED_SHA:-}; refusing to work on it." >&2
        exit 4
      fi
      git checkout -q -f -B "$BRANCH" "$APPROVED_SHA"
      merge_base
    elif git rev-parse --verify --quiet "refs/remotes/origin/$BRANCH" >/dev/null; then
      git checkout -q -f -B "$BRANCH" "origin/$BRANCH"
      merge_base
    else
      git checkout -q -f -B "$BRANCH" "origin/$BASE_BRANCH"
    fi
    echo "Checked out $BRANCH at $(git rev-parse --short HEAD)"
    ;;

  run)
    cd repo
    # No background work: claude -p doesn't exit while any is alive, and each finished task can wake the
    # agent for another turn and another result. This also drops the Agent tool's run_in_background. A long
    # command blocks for up to 30 minutes instead of being moved to the background at the Bash timeout.
    export CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1 BASH_DEFAULT_TIMEOUT_MS=1800000 BASH_MAX_TIMEOUT_MS=1800000
    args=(-p --model "$MODEL" --output-format stream-json --verbose
      --dangerously-skip-permissions --permission-prompts none
      --disallowedTools ScheduleWakeup CronCreate CronDelete CronList
      --json-schema "$(cat /work/.workshop/schema.json)")
    if [ -n "${EFFORT:-}" ]; then args+=(--effort "$EFFORT"); fi
    if [ -n "${MAX_TURNS:-}" ]; then args+=(--max-turns "$MAX_TURNS"); fi
    if [ -n "${MAX_BUDGET_USD:-}" ]; then args+=(--max-budget-usd "$MAX_BUDGET_USD"); fi
    if [ -n "${RESUME:-}" ]; then
      # Paused (usage or by hand) or continued after a turn or time limit: same session, same workspace.
      resume_prompt="Continue the task from where you stopped. When it's finished, return the structured result."
      exec claude "${args[@]}" --resume "$SESSION_ID" "${RESUME_PROMPT:-$resume_prompt}"
    fi
    exec claude "${args[@]}" --session-id "$SESSION_ID" \
      --append-system-prompt-file /work/.workshop/system.md < /work/.workshop/prompt.md
    ;;

  publish)
    # /work/repo is whatever the agent left behind: hooks, filters, config, even a fake .git. The write
    # token is in this environment, so no git command runs in it. Its commits are copied as data into a
    # fresh repository with git's default config, and everything else (the leftover commit, the push)
    # happens there.
    src="$PWD/repo"
    if [ -L "$src/.git" ] || [ ! -d "$src/.git" ]; then
      echo "repo/.git isn't a directory; refusing to publish." >&2
      exit 1
    fi
    export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
    unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
    neutral=(-c core.hooksPath=/dev/null -c core.fsmonitor=false -c submodule.recurse=false
      -c diff.ignoreSubmodules=all -c "user.name=$GIT_NAME" -c "user.email=$GIT_EMAIL")
    g() { git "${neutral[@]}" "$@"; }
    pub=$(mktemp -d)
    trap 'rm -rf "$pub"' EXIT
    g init -q --template= "$pub"
    cd "$pub"
    # A local fetch runs upload-pack in the agent's repository, which is safe on an untrusted one.
    g fetch -q --no-tags "$src" "+HEAD:refs/heads/$BRANCH" "+refs/remotes/origin/*:refs/remotes/origin/*"
    rm -f .git/FETCH_HEAD
    g symbolic-ref HEAD "refs/heads/$BRANCH"
    # Agents occasionally leave work uncommitted; keep it rather than lose it. Our git dir over their
    # work tree, and no `git status`: it starts git inside nested repositories, running their config.
    w=(--git-dir="$pub/.git" --work-tree="$src")
    g "${w[@]}" reset -q
    g "${w[@]}" add -A
    # A task's ticket batch is read by Workshop from the volume, never pushed.
    g "${w[@]}" rm -r -q --cached --ignore-unmatch -- .workshop-tickets
    if ! g "${w[@]}" diff --cached --quiet; then
      if [ -n "${APPROVED_SHA:-}" ]; then
        # Someone else's pull request gets one merge commit: leftovers go into it.
        g "${w[@]}" commit -q --amend --no-edit --no-verify
      else
        g "${w[@]}" commit -q --no-verify -m "Commit changes the agent left uncommitted"
      fi
    fi
    if [ -n "${APPROVED_SHA:-}" ]; then
      # Someone else's pull request: push one merge commit on top of the approved commit, and nothing else. The
      # lease is the approved commit, so a contributor's later push is never merged in or overwritten.
      read -r -a parents <<< "$(g rev-list --parents -n1 HEAD)"
      if [ "${#parents[@]}" != 3 ] || [ "${parents[1]}" != "$APPROVED_SHA" ] || ! g merge-base --is-ancestor "${parents[2]}" "origin/$BASE_BRANCH"; then
        printf '{"refused":"shape"}\n'; exit 4
      fi
      if [ -n "${CARRY_BRANCH:-}" ]; then
        # Workshop can't push to the head: the merge commit goes to Workshop's own branch in the base repository,
        # but only while the pull request's head is still the approved commit. The branch is rebuilt every run.
        if [ "$(g ls-remote "$PUSH_URL" "$HEAD_REF" | cut -f1)" != "$APPROVED_SHA" ]; then
          printf '{"refused":"moved"}\n'; exit 4
        fi
        g push --force "$PUSH_URL" "HEAD:refs/heads/$CARRY_BRANCH"
        printf '{"before":"%s","after":"%s","ahead":%s,"carried":"%s"}\n' "$APPROVED_SHA" "$(g rev-parse HEAD)" "$(g rev-list --count "origin/$BASE_BRANCH..HEAD")" "$CARRY_BRANCH"
        exit 0
      fi
      if ! g push --force-with-lease="refs/heads/$BRANCH:$APPROVED_SHA" "$PUSH_URL" "HEAD:refs/heads/$BRANCH"; then
        if [ "$(g ls-remote "$PUSH_URL" "refs/heads/$BRANCH" | cut -f1)" != "$APPROVED_SHA" ]; then
          printf '{"refused":"moved"}\n'; exit 4
        fi
        exit 1
      fi
      printf '{"before":"%s","after":"%s","ahead":%s}\n' "$APPROVED_SHA" "$(g rev-parse HEAD)" "$(g rev-list --count "origin/$BASE_BRANCH..HEAD")"
      exit 0
    fi
    # Tasks set SKIP_EMPTY: with no commits ahead of base there's nothing to push.
    if [ -n "${SKIP_EMPTY:-}" ] && [ "$(git rev-list --count "origin/$BASE_BRANCH..HEAD")" = 0 ]; then
      printf '{"ahead":0}\n'; exit 0
    fi
    # Only report success once a push has gone through. If the branch moved on the remote since
    # prepare, merge its commits in and try again rather than lose the agent's work.
    pushed=
    for _ in 1 2 3; do
      before=$(g ls-remote "$PUSH_URL" "refs/heads/$BRANCH" | cut -f1)
      # The lease is the tip prepare (or the last merge) saw: a rebase or amend by the agent goes
      # through, and only a branch that really moved on the remote is rejected.
      seen=$(g rev-parse -q --verify "refs/remotes/origin/$BRANCH" || true)
      if g push --force-with-lease="refs/heads/$BRANCH:$seen" "$PUSH_URL" "HEAD:refs/heads/$BRANCH"; then pushed=1; break; fi
      g fetch -q "$PUSH_URL" "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH"
      rm -f .git/FETCH_HEAD
      # No work tree here, so merge the trees directly (fast-forwarding when nothing of ours is new).
      if g merge-base --is-ancestor HEAD "origin/$BRANCH"; then
        g reset -q --soft "origin/$BRANCH"
      elif merged=$(g merge-tree --write-tree HEAD "origin/$BRANCH"); then
        tree=$(printf '%s\n' "$merged" | head -n1)
        g reset -q --soft "$(g commit-tree "$tree" -p HEAD -p "origin/$BRANCH" -m "Merge remote-tracking branch 'origin/$BRANCH' into $BRANCH")"
      else
        status=$?
        if [ "$status" -ne 1 ]; then exit "$status"; fi
        # A real conflict: keep the work on a separate branch for the owner and fail the run.
        rescue="$BRANCH-unmerged-$(g rev-parse --short HEAD)"
        g push "$PUSH_URL" "HEAD:refs/heads/$rescue"
        printf '{"rescued":"%s"}\n' "$rescue"
        exit 3
      fi
    done
    if [ -z "$pushed" ]; then echo "Gave up pushing $BRANCH after 3 attempts." >&2; exit 1; fi
    ahead=$(g rev-list --count "origin/$BASE_BRANCH..HEAD")
    # Workshop reads this line: whether anything new was pushed, and how far the branch is ahead of base.
    printf '{"before":"%s","after":"%s","ahead":%s}\n' "$before" "$(g rev-parse HEAD)" "$ahead"
    ;;

  usage-probe)
    # One tiny turn (~700 tokens): its first API response reports the 5-hour and weekly usage.
    exec claude -p --model "${PROBE_MODEL:-claude-haiku-5-5}" --system-prompt 'Reply with the single word OK.' \
      --tools '' --max-turns 1 --output-format stream-json --verbose --no-session-persistence OK
    ;;

  *)
    echo "usage: workshop-agent prepare|run|publish|usage-probe" >&2
    exit 2
    ;;
esac
