# 184: Choose whose tickets each repository works on

## Context

Workshop works only on issues opened by the global **Ticket authors** (Settings, `settings.authors`, seeded with the GitHub App's owner) plus Workshop's own App (`isAllowedAuthor` in `server/src/tickets.ts`). The ticket mentions PR #181, which added a per-repository "any author" option. That PR isn't on `main` (no `any` mode exists in the code), so this design adds the whole per-repository choice:

- **Your ticket authors** (default, as today);
- **Selected people**: your ticket authors plus a per-repository list of GitHub users, picked from the repository's contributors or entered by handle (checked against GitHub);
- **Anyone**: every issue in the repository.

The goal is that someone else's public issue never gets worked on unless you chose that for the repository.

## Approach

- Two new `repos` columns: a mode and a JSON list of logins. Your global ticket authors and Workshop's App are always allowed in every mode. "Me" in the ticket means the global list, which already defaults to you. Keeping it there means PR approvals and review feedback, which use `settings.authors` as reviewers, don't change.
- `isAllowedAuthor(login, repo)` takes the repository. Every caller already has the repo row, or can get it with `getRepo`, so this is the only filtering change. Comment filtering in the runner uses the same function. So under "Selected people" the selected users' comments reach agents, and under "Anyone" every comment does. That's the same level of trust as letting those people open the ticket, and it's needed: they're the ones who answer the agent's questions.
- Handles are checked when you save. Logins already saved are trusted. Each new login is looked up on GitHub (`GET /users/{username}`) and stored with GitHub's casing. An unknown handle refuses the whole save.
- Contributors come from `GET /repos/{owner}/{repo}/contributors`: first page, 100 entries, `type === 'User'` only. The client fetches them only when you pick "Selected people" and offers them as `<datalist>` suggestions on the handle input. That's one control for both ways of choosing, with no new dependency.
- Changing the mode or the list resets the repository's `synced_at`, the way changing global authors does (`api.ts:176`), so a full sync picks up open tickets that earlier syncs skipped. Tickets by people who are no longer allowed stay in the table, but every scheduler path re-checks `isAllowedAuthor`, so nothing new starts on them.

## Changes

**`server/src/db.ts`**: append a migration:
```sql
ALTER TABLE repos ADD COLUMN authors TEXT NOT NULL DEFAULT 'yours'; -- yours, selected or any: whose tickets this repository works on
ALTER TABLE repos ADD COLUMN selected_authors TEXT NOT NULL DEFAULT '[]'; -- JSON logins allowed with 'selected', besides your ticket authors
```

**`server/src/api-types.ts`**: `export type RepoAuthors = 'yours' | 'selected' | 'any';`. Add to `RepoView`:
- `authors: RepoAuthors`, documented as "Whose tickets this repository works on. Your ticket authors (Settings) and Workshop's App always count.";
- `selectedAuthors: string[]`.

**`server/src/tickets.ts`**:
- `RepoRow` gains `authors: RepoAuthors; selected_authors: string;`, and `repoView` maps them (`JSON.parse` the list).
- Change the signature to `isAllowedAuthor(login: string, repo: Pick<RepoRow, 'authors' | 'selected_authors'>)`. Order of checks: global authors, then `repo.authors === 'any'`, then (`'selected'`) a case-insensitive match in the parsed list, then the App bot check. Update the doc comment.

**Call sites** (pass the repo):
- `scheduler/sync.ts:62` (`repo`);
- `scheduler/raise.ts:27` and `:94` (`repo`);
- `scheduler/runner.ts:281`, `:298` and `:733` (`ctx.repo`);
- `scheduler/loop.ts:398`, `:409` and `:674` (`repo`; at 398 the preceding `!repo?.enabled` already narrows it);
- `spend.ts:342` (`repo`);
- `http/api.ts:273` (use `repo &&`: `check(t && repo?.enabled && isAllowedAuthor(t.author, repo), …)`).

`tsc` will flag any call site this list misses.

**`server/src/providers/types.ts`**: add to `VcsHost`:
```ts
/** Logins of people (not bots) who have committed to the repository, most commits first, at most 100. */
contributors(repo: RepoRef): Promise<string[]>;
/** The user's login as the host spells it, or null when no such user exists. */
findUser(repo: RepoRef, login: string): Promise<string | null>;
```

**`server/src/providers/github/index.ts`**: implement both with `this.kit(repo)`:
- `contributors`: `request('GET /repos/{owner}/{repo}/contributors', { ...split(repo), per_page: 100 })`. GitHub answers 204 with no body for an empty repository, so guard with `Array.isArray(data)`. Filter `type === 'User'` and map `login`.
- `findUser`: `request('GET /users/{username}')` returns `data.login`. A 404 returns null; rethrow anything else.

**`server/src/http/connections.ts`**:
- `PUT /repos/:id` accepts `authors` and `selectedAuthors`. Validate in the check-everything-first block:
  - `authors` must be one of the three values: `'Choose your ticket authors, selected people or anyone.'`;
  - `selectedAuthors`: an array of strings, at most 100, each trimmed with a leading `@` removed, deduplicated case-insensitively, matching `/^[A-Za-z0-9-]{1,39}$/` (same message as `api.ts:169`);
  - then resolve each login not already in the stored list through `vcsFor(repo).findUser(repoRef(repo), login)`. Null gives a 400 `GitHub has no user called "<login>".`; a thrown error gives a 502 `Workshop couldn't check "<login>" on GitHub: <message>`.
  - After the checks, write the columns. If either changed: `UPDATE repos SET synced_at = NULL`, `syncSoon()`, publish `tickets` and `runs`, and `kick()` (alongside the existing `selection` publishes).
- New `GET /repos/:id/contributors` returns `{ logins: string[] }`: the contributors minus your global ticket authors (case-insensitive). 404 if the repo is missing. A provider error gives a 502 `Workshop couldn't list the contributors: <message>`. It stays session-only like the other `/repos` routes, so `openapi.ts` doesn't change.

**`client/src/repo-settings.ts`**:
- `RepoDraft` gains `authors: RepoAuthors; selectedAuthors: string[]`.
- `repoChanges` adds `authors` when it differs, and `selectedAuthors` when the list differs (compare `join(',')`). Widen the body type to allow `string[]`.

**`client/src/pages/Connections.tsx`** (`RepoRow`):
- `saved()` includes both new fields.
- Add a select in the form, after "Tickets to work on", using the same markup: label "Whose tickets", options "Your ticket authors", "Selected people", "Anyone".
- When the draft is `selected`, show a row under the form controls, still inside the form:
  - the selected logins as `.tag`s, each with a small `link` button "Remove";
  - an input (placeholder "GitHub username", `list` pointing to a `<datalist>` of contributors not already chosen) with a button "Add person", which appends the trimmed handle to the draft. Enter in that input adds the person rather than submitting the form;
  - a muted note: "Your ticket authors always count. Workshop checks new names on GitHub when you save."
  - Fetch contributors once, on first entering `selected`, with `api<{ logins: string[] }>(\`/repos/${repo.id}/contributors\`)`. If that fails, show the error with `error-text` and keep the handle input working.
- When the draft is `any` and the repository isn't private, show `<Status tone="attention">Anyone who can open an issue on {fullName} can have Workshop work on it, and agents read every comment.</Status>`.
- Header tags: `Anyone's tickets` for `any`, and `+N people` for `selected` with a non-empty list.
- Add one sentence to the Repositories help paragraph: "Whose tickets chooses who can have Workshop work on their issues: your ticket authors from Settings, people you select, or anyone."

**Docs**:
- `README.md:141` and `:185`;
- `docs/design/architecture.md:115`;
- `docs/design/prioritisation.md:11` (the "Allowed authors" row now says Settings plus the repository);
- `server/AGENTS.md`'s "Untrusted text stays data" invariant.

All of these mention the per-repository choice.

## Data and interfaces

- Migration: the two columns above. Existing repositories default to `yours`, which behaves as today.
- `RepoView`: `authors`, `selectedAuthors`.
- `PUT /api/repos/:id`: optional `authors` and `selectedAuthors` fields.
- New `GET /api/repos/:id/contributors` returns `{ logins }`.
- `VcsHost`: `contributors` and `findUser`.

## Tests

- `server/test/pipeline.test.ts`, next to "ignores tickets by other authors" (around line 4564) and the sync tests:
  - with the fake GitHub listing a ticket by `stranger`, sync skips it under `yours`, stores it under `any`, and under `selected` stores it only when `Stranger` is in the list (case-insensitive);
  - the queue skips a stored `stranger` ticket again after switching back to `yours`;
  - under `selected`, the task prompt includes a selected user's comment and still leaves out a third person's.
  - Add `contributors`/`findUser` to the fake VCS if it is a full object.
- `server/test/api.test.ts`, extending `fakeVcs` with `contributors` and `findUser`:
  - an invalid mode or a bad handle gives 400;
  - an unknown user (`findUser` → null) gives 400 and writes nothing, not even other fields in the body;
  - `@octocat` is stored as GitHub's `Octocat`;
  - logins already saved aren't looked up again;
  - a change resets `synced_at`;
  - `GET /repos/:id/contributors` leaves out the global authors, gives 502 with the message when the provider throws, and 404 for an unknown repo.
- `server/test/github.test.ts`: `contributors` drops `type: 'Bot'` entries and returns `[]` for a 204 with empty data; `findUser` gives null on 404 and rethrows on 500.
- `client/test/repo-changes.test.ts`: `authors` and `selectedAuthors` show up only when changed.
- Run `npm run typecheck` and `npm test`.
- Browser check: run the dev servers and seed a GitHub connection plus an enabled repo in the database, since there's no real GitHub. A contributors call failing is fine; it shows the error state. Screenshot the repository row in each mode at desktop and phone widths, in both themes, and save them to `/work/media/`.

## Risks and open questions

- **Interpretation of "me"**: this design maps it to the global Ticket authors and always includes them under "Selected people". If the owner wanted "Selected people" to exclude themselves, it's a one-line change in `isAllowedAuthor`.
- **Comments under Anyone**: every commenter's text reaches agents, which widens prompt-injection exposure on public repositories. The UI warning says so. The alternative (only the ticket's author, your authors and the bot) was rejected because it adds a second rule for little gain: a stranger can already open the ticket itself.
- **Contributor list size**: the list holds only commit contributors (top 100), so issue-only users have to be typed. That's acceptable because the input takes any handle.
- **Existing views**: tickets stored under a broader mode still show on the Tickets page after narrowing, as already happens when global authors change. The scheduler never starts work on them.
