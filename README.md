# Workshop

Workshop works through your GitHub issues while you're away, using the Claude allowance you'd otherwise leave unused. It picks up issues from the repositories you choose and runs Claude Code agents in Docker containers on machines you control. The agents classify, design, adversarially review, implement, review the code and merge, and the result is pull requests for you to review. A web UI shows what's running and what's waiting on you, and stays inside the allowance limits and agent host schedules you set.

- **[How it works](#how-it-works)**: the pipeline and its labels
- **[Install](#install)**: Docker Compose, first sign-in
- **[Set up](#set-up)**: GitHub, agent hosts, Claude, repositories
- **[Day to day](#day-to-day)**: questions, reviews, failures
- **[Configuration](#configuration)**, **[Security](#security)**, **[Development](#development)**

Design notes: [docs/design/architecture.md](docs/design/architecture.md) and [docs/design/workflow.md](docs/design/workflow.md). The original brief is in [docs/design/requirements.md](docs/design/requirements.md).

## How it works

```
 your browser ──► Workshop (one container) ──► GitHub (issues, pull requests)
                       │
                       └──► agent hosts (Docker) ──► agent containers running `claude -p`
```

Every few minutes Workshop reads open issues opened by you (or anyone else you list as a ticket author) in the repositories you've turned on. Each issue moves through these stages:

1. **Classify.** The Classifier sizes the issue XS to XL, or declines it with a reason. Workshop creates a branch linked to the issue. A ticket waits while GitHub shows it as blocked by an open issue, and the Classifier can add that link itself when a ticket needs another one first.
   - **Large tickets are broken down.** A ticket the Classifier would size L or XL is replaced by two to eight smaller tickets, each of which can be built, tested and merged on its own and is small enough for a reviewer to read. Workshop opens them (nominated, if the original was), links the ones that wait for another, lists them on the original, and leaves the original alone with the `workshop/split` and `workshop/skip` labels; close it when its parts are done. The only exception is a ticket that has to land as a single change: it stays whole, and the Classifier says why.
   - **Running out of turns or time continues from progress.** If an agent hits its turn limit or time limit, Workshop continues the same session on the same volume with fresh limits, up to twice. Only an L or XL ticket that still runs out after that gets `workshop/too-big` and goes back to the Classifier to be broken down.
   - A part can itself be broken down once more; a part of a part is worked on as it is.
2. **Design** (M, L and XL only). The Design agent writes a design doc on the branch.
3. **Design review** (L and XL only by default; per repository, only on tickets labelled `workshop/adversary`, or never). The Design adversary attacks the design and revises it.
4. **Implement.** The Implementation agent writes the change and tests and pushes them.
5. **Code review.** The Code reviewer reads the change and runs the tests, and reports what it finds. It changes nothing.
   - Severe problems (the change doesn't do what the ticket asks, breaks something, loses data, opens a security hole) send the ticket back automatically: to design when the design is at fault and the ticket has one, otherwise to implementation. This happens up to 3 times per review round. Problems that remain after that are flagged at the top of the pull request. **Send back for rework on** (per repository) lowers the bar to moderate findings (verified problems with a concrete consequence) or to all findings.
   - Everything else goes into the pull request for you to decide on. Workshop then opens the pull request and asks for your review.
6. **Your review.**
   - Approve, and Workshop merges the pull request (through GitHub, no tokens needed), closes the issue and deletes the branch. Only real merge conflicts need the Merge agent.
   - Approve a pull request someone else opened (from a branch or a fork), on GitHub or with "Merge this pull request" on the Tickets page, and Workshop tracks it at the merge step. Workshop merges it through the API like its own pull requests. When it conflicts, the Merge agent resolves it and pushes the merge commit to the pull request's own branch where Workshop can: a branch in the same repository, or a fork that allows maintainer edits with a classic personal access token. Where Workshop can't push (forks under an App connection, forks without "allow edits by maintainers", organisation-owned forks), the Merge agent resolves the conflict on `workshop/pr-<n>` in your repository, and Workshop merges that branch's pull request with a merge commit so the original is credited and GitHub marks it merged. This puts the contributor's code on a branch in your repository, where `push` workflows run with the repository's secrets. Review a fork's changes to `.github/workflows` and build scripts before you approve. A new push, requested changes or closing drops the approval.
   - Request changes, and the Classifier sizes just those changes and the pipeline runs again on the same branch.

Any agent can stop and ask you a question as a comment on the issue. You answer, remove the `workshop/needs-info` label, and the same stage picks up where it left off.

State lives in `workshop/` labels on the issue, so you can steer a ticket on GitHub. For example, remove `workshop/skip` to have a declined ticket classified again. The full table is in [docs/design/workflow.md](docs/design/workflow.md).

Agents work as Workshop's own GitHub App bot, so you review their pull requests normally and GitHub notifies you about questions and review requests. (Workshop can sign in as you with a personal access token instead: see [Set up](#1-github).)

Before starting an agent, Workshop checks:
- the operation mode, and the time zone;
- your Claude allowance (by default, nothing new starts when the agents running need the rest of the 5-hour window up to 85%, or above 80% of the weekly one);
- that an agent host is reachable and has a free slot;
- that no other agent is working on the same ticket.

## Install

You need:

- A machine to run Workshop: anything with Docker, or Podman.
- One or more **agent hosts**: machines with Docker where agents run. This can be the same machine.
- A **GitHub** account, plus any organisations whose repositories you want to include.
- A **Claude subscription** (Pro or Max), an **Anthropic API key**, or both.

Copy [docker-compose.yml](docker-compose.yml) (or paste it into a Portainer stack), set `WORKSHOP_PASSWORD` and `WORKSHOP_SECRET_KEY`, and start it:

```sh
docker compose up -d
```

Open `http://<host>:8080`. On first sign-in, enter the password, then scan the QR code with an authenticator app (1Password, Google Authenticator, Aegis…) and enter the code it shows. From then on, signing in takes both. Sign in straight after the first start: until an authenticator is enrolled, the password alone can enrol one.

Workshop starts **paused**. Nothing runs until you switch the top bar to Always on.

**Before exposing it to the internet**, put it behind a TLS reverse proxy (Caddy, Traefik, nginx). The proxy must pass the original `Host` header (or set `X-Forwarded-Host`): Workshop refuses changes whose origin doesn't match the address you're using. With nginx that means `proxy_set_header Host $host;`. A VPN such as Tailscale, or Cloudflare Access, in front of it adds a second layer. Workshop holds credentials for your code and your agent hosts. See [Security](#security).

## Set up

The dashboard shows a checklist until these are done. Everything happens on the **Connections** page.

### 1. GitHub

Click **Create the GitHub App**. GitHub opens a pre-filled page; click **Create GitHub App** and you're sent back to Workshop. Then click **Install on an account or organisation**, choose an account (your own, or an organisation you own), and pick repositories. Repeat for each organisation.

- **Permissions requested:** contents, issues, pull requests, workflows and Actions (read and write); checks, statuses and metadata (read). Workflows lets agents push changes to `.github/workflows`, which means they can change your CI and anything it can reach, such as Actions secrets. Apps created before this was added need Workflows granted in the App's settings, and the installation's owner has to accept it. Until then, agents push without it, and GitHub rejects any push that touches workflow files.
- **Actions, for agents on tasks:** lets them run, re-run and cancel workflows. Apps created before this was added need it too: on GitHub, open the App's settings → **Permissions & events** → **Repository permissions**, set **Actions** to **Read and write** and save, then accept the new permission on each installation (**Settings → Applications → Installed GitHub Apps → Review request**). Agents started after that have it. Until then they manage issues and pull requests only, and say so when a task needs more.
- **"Public" App:** GitHub only lets a private App be installed on the account that owns it, so the App is public-installable. Anyone who found its link could install it on *their* repositories, which would only give *your* Workshop access to them. Workshop ignores installations that didn't come back through its own Install button (you can approve others by hand).
- **Redirects:** GitHub sends your browser back to the address you used to open Workshop, so it doesn't need to be reachable from GitHub itself. If GitHub refuses an `http://` LAN address during setup, do the one-time setup through an HTTPS address. Alternatively, create an App by hand and use **Use an existing App instead** (App ID plus a private key).

Creating the App also enrols **GitHub Issues** as the ticket source and adds the App's owner to your ticket authors.

**Or sign in as yourself, with a personal access token.** Click **Use an existing App or a personal access token instead**, choose **You, with a personal access token** and paste the token. Use this when you can't install an App on an organisation, or want the commits, comments and pull requests to be yours. To switch a connection that already uses an App, edit it and make the same choice.

- **Token:** a fine-grained token with contents, issues, pull requests and workflows (read and write) on the repositories Workshop should work on, or a classic token with the `repo` and `workflow` scopes. The **Repositories** list shows every repository the token can push to.
- **Reviewing:** GitHub doesn't let you approve or request changes on your own pull request, and nobody is notified of a question you ask yourself, so check Workshop's **Needs you** list.
  - To accept the work, merge the pull request yourself on GitHub, or turn on **Merge without review** for the repository. Another ticket author's approval still works.
  - To send it back, submit a review with **Comment**. A comment review from you on the latest commit counts as requesting changes. Plain comments on the pull request still don't.
- **Less isolation than the App:** the App hands each fetch and push a token for one repository that expires in an hour. A personal access token can't be narrowed, so those two containers get the token itself. Agents never get this token.
- **Agents on tasks** have no GitHub access with this sign-in unless you make a second token for them: edit the connection and fill in **Token for agents on tasks**. They can do everything that token allows, on every repository it reaches, so use a fine-grained one with issues, pull requests and Actions (read and write) and contents (read) on only the repositories you need. What they do with it shows as you, so an approval they give counts as yours. To take it away, revoke it on GitHub.

### 2. Agent hosts

Add each machine that should run agents under **Agent hosts**. Workshop pulls the agent image the first time it's needed.

- **SSH (other machines):** create a key just for Workshop with `ssh-keygen -t ed25519 -N "" -f workshop` and add `workshop.pub` to `~/.ssh/authorized_keys` of a user in the `docker` group. Paste the private key into Workshop. The host needs the `docker` CLI. Workshop pins the host's SSH key on first connection and refuses it if it changes.
- **Local socket (this machine):** uncomment the socket lines in `docker-compose.yml`. With rootless Podman, mount `/run/user/<uid>/podman/podman.sock` instead and use that path. This gives Workshop root-equivalent access to the machine.
- **TCP with mutual TLS:** paste the CA, client certificate and key. Never expose plain TCP port 2375.

**Agents at once** (default 1) and the **per-agent CPU and memory** limits control capacity. The connection check shows the machine's CPUs and memory and how many agents would fit.

Not every agent needs the same machine. A host can keep extra slots, with their own CPU and memory limits, for two other sizes:

- **Small agents** are the Classifier, which only reads the ticket and the code. A few small slots let triage carry on while the standard slots are busy.
- **Large agents** are the ones that drive a browser, and Implementation and the Code reviewer on XL tickets.

With 0 or nothing in a size's "at once" field, those agents run as standard ones. When an agent's own slots are full, it may use a free slot of a larger size (small, then standard, then large), unless a larger agent that could use that slot is ready to start. Larger agents never use smaller slots: when every large slot is taken, the next large agent waits. The dashboard shows how many of a host's slots smaller agents have borrowed.

Repositories that need other toolchains (Android SDK, Ruby, Go…) can have their own image. Press **Set up agent image** on the repository (step 4): Workshop opens a ticket asking an agent to add `.workshop/Dockerfile` (`ARG WORKSHOP_BASE` then `FROM ${WORKSHOP_BASE}`), or to decline if the standard image is enough. Once that's merged, each run builds the Dockerfile from the default branch on its agent host, on top of the image the run would otherwise use, and reuses the build until the folder or that image changes. If the build fails, the run uses the standard image and Workshop raises an alert. A `workshop.environment` label on the image is passed to agents as a description of their environment. You can also set a prebuilt image on the repository, which takes precedence over `.workshop/` and is used for every run. Workshop has two images, `workshop-agent` and `workshop-agent-browser` (the same plus Playwright with headless Chromium). Implementation runs on tickets labelled `workshop/needs:browser` use the browser image; the Classifier sets that label, and you can set it yourself. A hand-set image is used for every run, so build it `FROM` the browser image if its tickets need a browser. The browser image's `workshop.capabilities` label tells agents what they have; agents on an image without a browser are told so.

### 3. Claude

Under **AI models**, add Claude with either or both of:

- **Subscription token:** on any computer with a browser, run `claude setup-token`, sign in, and paste the `sk-ant-oat01-…` token. It lasts about a year; Workshop raises an alert if Claude starts rejecting it.
- **API key:** from platform.claude.com. Runs billed this way are capped per run and per day (Settings).

The connection check runs a tiny Claude Code session on an agent host (about 700 input tokens on Haiku) and shows your current 5-hour and weekly usage. It also looks up which models the connection offers, by trying each one with the same tiny session, and repeats that once a day. Agents are pre-assigned: Haiku for the Classifier, Opus for Design, the Design adversary and the Code reviewer, Sonnet for Implementation and Merge. Change this on the **Agents** page, along with each agent's billing (subscription or API key), effort, instructions, turn limit and time limit. The page has a tab for each pipeline shape, listing the agents it runs in order; agents that run in both (such as the Classifier) share their settings but have separate instructions for each.

### 4. Repositories

Once the App is installed, the **Repositories** list shows every repository it can see. Tick the ones Workshop should work on. Turning a repository on creates its `workshop/` labels. A newly enrolled repository starts with nominated tickets only, so nothing is picked up until you nominate it or switch it to all open tickets. Adding `workshop/skip` to a ticket removes it from Workshop on the next sync (any run stops, and it leaves the board) until you remove the label. A repository can work on all its open tickets or only those you nominate by adding the `workshop/nominated` label (or pressing **Nominate** on the Tickets page). Give a repository a priority to have its tickets go first. Priority only orders the work: a free agent slot that the higher repositories have nothing ready for goes to the next ticket that fits it.

**Merge without review** (off by default) merges each pull request as soon as GitHub allows it, without waiting for your approval: useful for letting a batch of tickets run overnight on a new project. Workshop still opens the pull request and requests your review, and requesting changes before it merges still sends the ticket back. Turning it on is refused if the default branch requires an approving review, since the App can't approve its own pull requests. Make CI a required status check first, or failing CI won't stop a merge.

**Agents open tickets for what they notice** (off by default) lets an agent report a real problem it comes across outside its ticket (a bug somewhere else, something already broken, a follow-up the change makes necessary) instead of fixing it there or ignoring it. Workshop opens a ticket for each, labelled `workshop/raised`, with a note saying which ticket it came from, and lists them in its comment on that ticket.
- At most three per run. One whose title an open ticket already has is left out.
- In a repository set to nominated tickets, the new tickets wait until you nominate them. In one that works on all open tickets, they're picked up like any other.
- Agents working on a `workshop/raised` ticket aren't asked, so noticed work can't keep producing more.
- When a ticket needs prerequisite work outside its scope that no open ticket covers, the Classifier, Design or Implementation agent can raise it as a blocker instead of asking you. Workshop opens it (or links an open ticket with the same title) as **blocked by**, and the ticket waits for it, then carries on from the same stage once it closes. Raised blockers also get `workshop/nominated` when the ticket has it.

**Push to the default branch, no pull request** (off by default) is for repositories that don't use pull requests. Once the code review passes, Workshop brings the ticket's branch up to date and puts its files on the default branch as one commit, comments the commit on the issue, closes it and deletes the branch. Nothing waits for you, and CI isn't waited for either: the Code reviewer's own test run is the check.
- The commit message is the first line of the branch's first commit, so it follows the repository's own style, with the ticket number added (`… (#12)`); later commits are listed underneath.
- If the default branch has moved on, Workshop merges it into the ticket's branch first; a conflict goes to the Merge agent.
- Severe problems that survive a rework hold the ticket with `workshop/needs-info` and a comment listing them. Remove the label to push it as it is.
- Other problems at or above the rework threshold that survive a rework don't hold it. With **Agents open tickets for what they notice** on, Workshop opens a follow-up ticket for each once the work is pushed. Findings below the threshold are only listed in the comment.
- A ticket that already has a pull request keeps using it. A rule on the default branch that refuses the push raises an alert.

### 5. Settings

- **Ticket authors:** Workshop only works on issues opened by these GitHub users, and leaves other people's comments out of what agents read. Keep this to yourself on public repositories. Each repository can also work on tickets from selected people or anyone ("Whose tickets" under Connections); your ticket authors always count.
- **Time zone**, used for agent host schedules that don't set their own, the API daily cap and usage charts. Hours themselves are set per agent host.
- **Allowance limits** (percentages of the 5-hour and weekly windows) and **API caps** (per run and per day in dollars) are set per connection on the Connections page, not here. The 5-hour window has two: running agents pause above the **pause limit**, and no new agents start above the **start limit**, so the running ones get to finish. What's above the pause limit is left for your own use of Claude. Workshop works out the start limit from how many agents are running and how much they've been using, so the pause limit is the only one of the two you need to set. If usage still gets close to it, the newest agents pause first, so the older ones can finish, and they carry on as those do. To set a fixed start limit instead, untick **Work out the 5-hour start limit from the agents running**.

Then switch the top bar from **Paused** to **Always on**. To move one ticket along while Workshop is paused, use **Run next stage** or **Run until it needs you** on its card on the Tickets page.

Scripts can do the same, launch agents and read usage over HTTP with an API token from Settings: see [docs/api.md](docs/api.md).

## Day to day

- **Needs you** on the dashboard lists questions to answer, pull requests to review, tickets that stopped after failures, and tasks whose agent has finished. A task stays there until you start another agent on it or close it. Dismiss hides a ticket you don't want to deal with yet; it comes back when the ticket needs you for something new.
- **Load a big feature or a new project:** click **Plan a feature** on the Tasks page, or copy [skills/feature-planner](skills/feature-planner) into `~/.claude/skills/` (or a repo's `.claude/skills/`) and ask Claude Code to plan the feature. It writes a plan, breaks it into small linked tickets, and loads them least dependent first, so Workshop never starts a ticket before its prerequisites exist.
- **Answer a question:** reply on the issue, then remove `workshop/needs-info`.
- **Review:** approve the pull request on GitHub to merge it, or request changes. Plain comments don't count. You can also merge it yourself on GitHub; Workshop notices at its next check and tidies up the labels. Closing the issue stops work on it, and Workshop closes its pull request and deletes its branch. Closing the pull request closes the issue as not planned.
- **A ticket that failed twice** gets `workshop/failed` and a comment with the error. Fix what's needed and remove the label to retry.
- **Watch an agent:** click a running agent to see its live transcript (its messages, every command and file it touched, and its to-do list). **Stop** kills it and labels the ticket `workshop/failed` so it won't restart until you remove the label.
- **Usage limits:** if an agent hits your limit mid-run, it's paused rather than failed, and resumes in the same session after the window resets.
- **Pausing by hand:** **Pause** on a run's page stops the agent after its current step and frees its host slot for something more important. It stays paused until you click **Resume**, which continues the same conversation; that first step re-reads the conversation so far, so it uses some extra usage.
- **Backfill spend:** `docker exec workshop node src/backfill-spend.ts` fills the project for older spend. Add `--from <copy of an old workshop.db>` (placed in the data volume) to recover runs that cleanup has since deleted.
- **Alerts** report hosts going offline or their containers losing the network (a host in that state takes no agents, and runs it fails that way don't count against the ticket), killed or out-of-memory containers, rejected Claude credentials, failed syncs and merges, and failed allowance checks.

## Configuration

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `WORKSHOP_PASSWORD` | yes | | Sign-in password, at least 12 characters |
| `WORKSHOP_SECRET_KEY` | yes | | Encrypts stored credentials. Keep a copy: if it changes, Workshop refuses to start rather than lose them |
| `TZ` | | `UTC` | Default time zone for host schedules, the API daily cap and usage charts |
| `PORT` | | `3000` | Port inside the container |
| `DATA_DIR` | | `/data` | Database, run logs and the per-ticket media store |
| `WORKSHOP_PUBLIC_URL` | | | Workshop's address as you open it, e.g. `https://workshop.example.com`. Used for screenshot links in pull requests; without it the PR says to open the ticket in Workshop. Agents on tasks also use it to read Workshop's API, so it must be reachable from your agent hosts' containers (not `localhost`); without it they can't |
| `WORKSHOP_AGENT_IMAGE` | | set at build | Agent image; each release pins the one built from the same commit |
| `WORKSHOP_AGENT_BROWSER_IMAGE` | | set at build | Agent image with a browser, used for Implementation on `workshop/needs:browser` tickets |
| `TRUST_PROXY` | | `loopback, linklocal, uniquelocal` | Which proxies' `X-Forwarded-*` headers to trust ([Express syntax](https://expressjs.com/en/guide/behind-proxies.html)) |
| `WORKSHOP_RESET_TOTP` | | | Set to `1` to remove the authenticator (lost phone). Remove it again after signing in |
| `WORKSHOP_INSTANCE` | | `workshop` | Label value that tells this Workshop's containers apart on a shared host |

Back up the data volume to keep history and configuration. Ticket state lives in the issue labels, so a lost database doesn't lose it.

## Security

- **Sign-in:** password plus TOTP; server-side sessions in HttpOnly cookies (Secure over HTTPS); 15-minute lockout after 5 failed attempts; cross-site writes refused; Content-Security-Policy.
- **Secrets:** GitHub App key, Claude token, API key, SSH and TLS keys are encrypted at rest (AES-256-GCM) and never sent back to the browser.
- **Agents on tickets never hold GitHub credentials.** A read token (one repository, one hour) is used to fetch and a write token to push, each in its own short container (with a personal access token, both get that token). The container running Claude has neither. Workshop itself applies labels, comments and pull requests from the agent's validated result.
- **Agents on tasks can use GitHub.** Each gets a token for its own repository that can change issues, pull requests and Actions and read the code, but not push or merge. It lasts an hour, Workshop replaces it while the agent works, and it goes only into that agent's container. Running a workflow can reach whatever that workflow can, such as Actions secrets. Don't grant the App Actions if you don't want that. With a personal access token they get only the separate token you add for them. GitHub tokens an agent prints are hidden in its log.
- **Agents on tasks can read this Workshop.** Each gets a read-only API token that is revoked as soon as the agent finishes, fails, is stopped or pauses. It can't change anything or reach connections and tokens, but it can read the runs, logs and tickets of every repository on the instance. Agents on tickets get no token. Leave `WORKSHOP_PUBLIC_URL` unset to turn this off.
- **Untrusted text:** only issues from your ticket authors (plus the people a repository selects, or anyone if you choose that for it) are processed, and other people's comments are dropped. Agents are told that ticket text can't change their rules.
- **Isolation:** agents run as a non-root user in throwaway containers with CPU and memory limits. They have open network access (for package installs) and skip permission prompts, which is what that mode is designed for.
- **Docker access is root-equivalent** on each agent host, whether by socket, SSH or TLS. Use machines you're comfortable giving that to.
- **Paid overage:** if extra usage is enabled on your Claude plan, a long run can continue into paid usage. Workshop stops starting new agents when Claude reports overage, but doesn't stop a running one.

## Development

Node 24 or newer. The server runs its TypeScript directly; there's no build step except for the client.

```sh
npm install
cp .env.example .env            # then set WORKSHOP_PASSWORD and WORKSHOP_SECRET_KEY
npm run dev:server              # API on :3000 (restarts on change)
npm run dev:client              # UI on :5173, proxying /api
npm test                        # unit and API tests, server and client
npm run typecheck
npm run build && npm start      # production build, everything on :3000
```

- **Agent image:** `podman build --target base -t workshop-agent:dev agent` and `podman build --target browser -t workshop-agent-browser:dev agent` (or `docker build`); point `WORKSHOP_AGENT_IMAGE` and `WORKSHOP_AGENT_BROWSER_IMAGE` at them. The `prepare` and `publish` steps can be tried against a local bare repository; the agent image section of [server/AGENTS.md](server/AGENTS.md) explains how.
- **Docker integration test** (real engine): `WORKSHOP_TEST_DOCKER_SOCKET=/var/run/docker.sock npm test --workspace server`.
- **CI:** [.github/workflows/build.yml](.github/workflows/build.yml) type-checks, tests and builds every push and pull request. Pushes to `main` publish `ghcr.io/<owner>/workshop` and `ghcr.io/<owner>/workshop-agent` and `ghcr.io/<owner>/workshop-agent-browser`. Each is built for amd64 and arm64, so Workshop and its agents run natively on Apple silicon and other ARM machines. Make both agent packages public in GitHub's package settings, because agent hosts pull it without credentials.

Contributor and agent notes: [AGENTS.md](AGENTS.md), [server/AGENTS.md](server/AGENTS.md), [client/AGENTS.md](client/AGENTS.md).
