# Design: agents on tasks can work with GitHub (#259)

## Context

The owner often wants a task agent to look after the repository on GitHub: sort the backlog, comment on issues, see why a workflow failed and run it again. Until now the container running an agent had no GitHub access at all. That stays true for agents on tickets, which work through text other people may have written and whose GitHub changes Workshop makes itself.

## Behaviour

- **Every run on a task gets access**, whichever agent it uses. The token is made each time a run's container starts, so a follow-up on a task that was already open has it, and so does a resumed run. Only agents already working when Workshop is upgraded go without.
- **With the GitHub App**, the token works on the task's repository only: issues, pull requests and Actions (read and write), contents, checks and statuses (read).
- **With a personal access token**, agents get a separate token the owner adds to the connection, **Token for agents on tasks**. Without one they have no access.
- `gh` is in the agent image and signed in. The task protocol says what the token allows, what the App hasn't been granted and how the owner fixes that, or why there is no token.
- If GitHub won't issue a token, the run goes on without one. The run log and the agent both say so.

## Decisions

**Contents stays read-only.** Workshop pushes the task's branch in the publish step, so the agent doesn't need to. GitHub also requires write access to contents for merging, so an agent can't merge a pull request whatever it reads.

**Ask only for what's granted.** Actions is a new permission. Existing Apps don't have it until the owner adds it and accepts it on each installation, and GitHub refuses a token request that names a permission the installation lacks. Workshop reads the installation's permissions before each request and asks for the overlap. Issues and pull requests therefore work straight away, and Actions from the first launch after it's accepted.

**A file, replaced while the agent works.** App tokens last an hour and the Task agent may run for two. An environment variable can't change in a running container, so the token is in a file that `GITHUB_TOKEN_FILE` names:

| Event | Token |
|---|---|
| Container starts | written before the agent starts (`StepSpec.privateFiles`) |
| 15 minutes before it expires | replaced through Docker's archive API (`Environment.putFiles`); tried again every 5 minutes on failure, with one warning in the run log |
| Workshop re-attaches after a restart | replaced at once, as its age isn't known |
| Container ends | goes with the container |

The file is in the container's own filesystem, not on the `/work` volume, so it never reaches the publish step or a commit. `gh` doesn't read a token from a file, so a small wrapper passes it on at every call. Images without `gh` can use `curl`.

Having agents fetch a fresh token from Workshop was the alternative. It needs `WORKSHOP_PUBLIC_URL`, which is optional, and an API that hands out credentials.

**Never Workshop's own personal access token.** It can't be narrowed to one repository or stopped from pushing. A second token lets the owner choose what agents may do, and leaving it empty keeps agents off GitHub. The connection form can't clear a stored secret, so the way to withdraw it is to revoke it on GitHub.

**Not revoked when the run ends.** The container is removed, and an App token that leaked expires within the hour.

## Risks

- Agents have open network access, so injected text in an issue could make one leak its token or misuse it. The limits are the token's scope and lifetime, and the protocol: change only what the task asks, and treat what GitHub returns as information.
- Actions write can start workflows that use repository secrets. An owner who doesn't want that can leave the permission out.
- Issues an agent opens count as written by Workshop, so Workshop may start on them. The protocol says so, and to add `workshop/skip` to one that should wait.
- With a personal access token, an agent acts as the owner, and an approval it gives on a pull request counts as theirs. The protocol tells agents not to approve unless asked.
- Agents print things. Workshop masks GitHub tokens in agent output before it logs or parses it, because logs are readable with read-only API tokens. This catches accidents, not an agent that encodes the token.

## Not included

Access to several repositories, repository settings, and GitHub Projects boards. Each needs broader permissions than one repository's.
