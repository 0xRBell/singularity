# Code Sessions

A **Code Session** is durable coding work on one or more **Worktrees**, executed by an ACP **Provider Profile**. Singularity owns the **Project**, the **Worktree**, and the **Code Session**. The provider owns the live tool loop. Nesting, **Briefs**, and the orchestration pattern are specified in [`08-orchestration.md`](./08-orchestration.md).

This follows [ADR-0004](../docs/adr/0004-singularity-owns-the-code-session-tree.md) and [ADR-0005](../docs/adr/0005-managed-worktrees-follow-the-code-session.md). Vocabulary is [`GLOSSARY.md`](../GLOSSARY.md).

---

## 1. The Code surface

**Bots** and **Code** are a two-way control at the top of the left rail. The canvas swaps. The window keeps the single hidden-inset titlebar from [`06-ui-ux-design.md`](./06-ui-ux-design.md).

A **Code Session** is not a **Bot**, a **Direct Chat**, a **Channel**, a **Thread**, or an **Actor**. Provider output in its transcript is the **Code Session** speaking. A human message is the human **Actor**. A steer from a **Bot** is that **Bot**. `code_session` is not added to the **Actor** union used by conversations, **Approvals**, or the audit log.

A person starts a **Code Session** from the Code surface. A **Bot** in a **Direct Chat**, **Channel**, or **Thread** can start one too. A **Routine** cannot. A **Routine** that needs code work wakes a **Bot**, and that **Bot** launches the **Code Session** under the rules below.

```text
┌──────────────────────────────────────────────────────────────────────────┐
│ ┌────────────────────┐                                                   │
│ │ ● ● ●              │   singularity / fix-auth            [Stop] [≡ ◫] │
│ │ ✦ Singularity      │   ─────────────────────────────────────────────  │
│ │ [ Bots | Code ]    │   transcript                                      │
│ │ ────────────────── │                                                   │
│ │  Approvals         │   ┌──────────────────────────────────────────┐   │
│ │                    │   │ Ask for a change…          ● Model  [↑] │   │
│ │  PROJECTS        + │   └──────────────────────────────────────────┘   │
│ │   singularity      │                                                   │
│ │     ● fix-auth     │   Inspector: selected Worktree                    │
│ │       ○ add-tests  │   files · diff · PR status                        │
│ │     ○ Archived     │                                                   │
│ │   other-repo       │                                                   │
│ └────────────────────┘                                                   │
└──────────────────────────────────────────────────────────────────────────┘
```

`Cmd+K` lists **Projects** and **Code Sessions** alongside **Bots**, **Channels**, **Routines**, and **Services**.

---

## 2. Projects

A **Project** is a git repository registered in the **Workspace**. v1 does not register a directory that is not a git checkout.

The path you add is that **Project**'s primary **Worktree**. The same repository is not registered twice.

Only a person registers a **Project**. A **Bot** or **Code Session** may request it, and that request is an **Approval**. Creating a **Worktree** inside a **Project** that is already registered does not require that **Approval**.

---

## 3. Worktrees

A **Worktree** is one working directory of a **Project** at one HEAD. Git's rule applies: a branch is checked out in at most one **Worktree**. If the branch is already checked out, Singularity uses that **Worktree** instead of creating another.

### 3.1 Two origins

| Origin | Created by | On archive or delete of the owning **Code Session** |
| --- | --- | --- |
| **Mounted** | You, or `git worktree add` you already ran. Includes the primary checkout. | Unmounted. The directory stays. |
| **Managed** | Singularity, under `~/.singularity/worktrees/<projectId>/<slug>/`. | `git worktree remove` after the rules in §3.3. |

Managed **Worktrees** live outside the **Project** and outside `~/Singularity/`. They are not inside `.claude/` or `.codex/`. The **Code Session** sandbox may read and write its own managed directories. The rest of `~/.singularity/` (database, daemon token) stays denied.

A new managed **Worktree**:

- Starts on a new branch. The default base is the **Project**'s default branch. The creator may name another base. Uncommitted work in the primary **Worktree** is not copied.
- Uses branch `singularity/<session-slug>` unless the creator edits the name.
- Copies gitignored paths listed in `.worktreeinclude` at the **Project** root when that file exists. This is the same filename Claude Code and Codex already share.
- Refuses a branch that is already checked out and mounts the existing **Worktree** instead.

### 3.2 One writer

A **Worktree** has at most one **Code Session** mounted as the writer. Any number of **Code Sessions** may mount it read-only. A second writer is refused while the first holds the lock. Finishing a turn releases the lock. Nobody else takes it automatically.

Giving a child the primary checkout is explicit. The write lock moves to that child until the child finishes or is archived.

### 3.3 Archive, delete, reopen

Archive keeps the transcript and removes managed **Worktrees** the **Code Session** created. Delete removes the transcript and those **Worktrees** too.

- Local branch, remote branch, and the GitHub pull request stay. Removal is `git worktree remove` only.
- A dirty managed **Worktree** asks once. The confirmation lists every dirty managed **Worktree** in the set.
- Removal waits while another **Code Session** still has that **Worktree** mounted.
- Archiving or deleting a parent does the same to every descendant.
- A child can be archived alone. The parent stays.
- A parent may archive a descendant whose managed **Worktree** is clean, with no further prompt.

An archived **Code Session** leaves the active rail and appears in an Archived group under each **Project** it mounted. Reopen restores the transcript and moves it back to the active list. Managed **Worktrees** are created again from branches that still exist. A missing branch leaves that mount empty until you add a **Worktree**. A checkout you mounted yourself is mounted again when the path is still on disk.

---

## 4. Starting a Code Session

The new-session control asks for:

| Field | Default |
| --- | --- |
| **Project** | None. Required. |
| **Provider Profile** | The last one you used on this surface, otherwise the first healthy profile. |
| Model | That profile's default model. |
| Base branch | The **Project**'s default branch. Shown when **Create worktree** is checked. |
| Branch | `singularity/<session-slug>`. Editable. |
| **Create worktree** | Checked. |

The same fields are what a **Bot** fills in when it launches a session. Checked creates a managed **Worktree**. Unchecked mounts the primary **Worktree**, read-only if another **Code Session** already holds the write lock.

The title comes from the first line of the opening prompt. You can rename it. The slug is derived from the title.

While it is running, a **Session** is the live **Provider Profile** process under that **Code Session**. Parking and resuming follow the same idle rules as a **Bot** **Session** in [`01-acp-and-providers.md`](./01-acp-and-providers.md).

### 4.1 Model, effort, and handoff

Model and effort can change at any time, with no **Approval**. **Session Handoff** to another **Provider Profile** is also unrestricted and needs no **Approval**. None of these changes propagate to children. Children keep the profile, model, and effort they were given. Handoff of one **Code Session** does not hand off its children.

When the **Driver** supports Code Mode, the **Code Session** shows a switch, default off. **Drivers** without it show nothing. v1 does not add a Singularity script runner that batches tools for every provider. Claude Code Mode remains that **Driver**'s capability ([ADR-0004](../docs/adr/0004-singularity-owns-the-code-session-tree.md)).

### 4.2 What the provider receives

A **Code Session** receives the **Workspace**'s enabled **MCP Servers** and **Skills**. Each mounted **Worktree**'s repo instruction file is included, labeled by **Worktree**, writable mount first. `~/Singularity/` instruction files are not copied in. The linked **Bot**'s instructions stay on the **Bot**.

The **ExecutionIsolator** for the provider process allows the mounted **Worktrees** and temp. It does not allow **Bot** homes, peer `private/` directories, or the rest of `~/.singularity/`. A **Bot** reaches a **Project** by steering the **Code Session**. Direct **Bot** access to that **Project** is a separate path grant on the **Bot**.

Secrets stay in the **Provider Profile**'s existing CLI login and `SecretStore` refs for MCP. They are not written into the **Worktree** or into a general shell environment beyond what that **Driver** already requires.

---

## 5. Autonomy Policy

A **Code Session** has its own **Autonomy Policy**. The linked **Bot**'s policy decides whether that **Bot** may launch or steer. It does not replace the session policy. Loosening a parent does not loosen its children.

The same **Approval** inbox as [`04-routines-and-services.md`](./04-routines-and-services.md) is used. Cards also render in the **Code Session** transcript and, when a **Bot** launched the root, on the card in that conversation.

| Posture | Runs without asking | Still asks |
| --- | --- | --- |
| `code_default` | Reads and edits inside mounted **Worktrees**. | Shell, network, and any path outside those **Worktrees**. |
| `code_loose` | Shell, commit, push, and opening or updating a pull request inside mounted **Worktrees**, plus everything `code_default` allows. | Paths outside those **Worktrees**, force-push, and pushing the default branch. |

`code_default` is the starting posture. You flip a session control to `code_loose`. A **Bot** cannot. Spawn grants in [`08-orchestration.md`](./08-orchestration.md) are narrower exceptions on top of `code_default`, not a switch to `code_loose`.

---

## 6. Pull request status

v1 pull-request actions use `gh` against GitHub remotes: push the **Worktree**'s branch, then open or update the pull request. Other forges get branches and commits only.

Singularity stores no pull-request record and does not call GitHub's API itself. `gh` is the client. While the **Code Session** is open, each mounted **Worktree** whose branch has a pull request shows status from:

```text
gh pr view <branch> --json number,title,url,state,isDraft,reviewDecision,statusCheckRollup,mergeStateStatus
```

Icons cover draft, open, merged, and closed, plus review and checks. Refresh happens when that session is the open canvas and after a push from that session. If `gh` is missing or logged out, the **Worktree** shows its branch and no status icon.

---

## 7. The Bot card

When a **Bot** launches a **Code Session**, the **Direct Chat**, **Channel**, or **Thread** shows one card rooted at that session. Children appear nested on the card with each **Worktree**'s pull-request status and a running / waiting indicator. Pending **Approvals** for the tree show on the card.

The **Bot** steers any session in the tree through the harness tool in §8. Steering sends a **Bot** message into that **Code Session** and starts a turn. It does not change that session's **Provider Profile**, model, effort, or **Autonomy Policy**.

Your message in the conversation goes to the **Bot**. The **Bot** decides whether to steer. Text you type in a **Code Session** composer goes only to that **Code Session**. The Code surface is where you watch and intervene. The conversation is where you talk to the **Bot**.

Opening a child shows its full transcript, including tool calls. The card does not inline the tool stream.

---

## 8. Harness tools

`singularity-harness` gains these tools, subject to the caller's **Autonomy Policy** and the **Approvals** in this document:

| Tool | Who | Effect |
| --- | --- | --- |
| `register_project` | **Bot** | Raises an **Approval** to register a git checkout. |
| `launch_code_session` | **Bot** | Creates a root **Code Session** with the fields in §4. |
| `steer_code_session` | **Bot** | Appends a **Bot** message to one **Code Session** in a tree that **Bot** launched, and starts a turn. |
| `read_code_session` | **Bot** | Returns status, **Brief**, latest parent/child messages, and pull-request status. Does not return the child's tool stream. |

---

## 9. Canvas

The Code rail lists **Projects**. Under each **Project** are the active **Code Sessions** that mount one of its **Worktrees**, children nested under their parent. A session mounted on two **Projects** appears under both. Archived sessions sit in an Archived group under each of those **Projects**.

The canvas is the selected **Code Session**: transcript, mounted **Worktrees** and their pull-request status, and its children. The inspector shows the selected **Worktree**'s file tree and diff. Commands the provider ran appear in the transcript. v1 has no embedded terminal.

Stop in one **Code Session** stops that session's turn. **Stop children** cancels descendant turns and leaves the parent running. **Stop All** (`Cmd+Shift+.`) cancels every live **Bot** turn and every live **Code Session** turn in the **Workspace**.

---

## 10. Records

These extend the schema in [`05-persistence-and-daemon-api.md`](./05-persistence-and-daemon-api.md). Every table still carries `workspace_id`.

| Table | Key columns | Notes |
| --- | --- | --- |
| `projects` | `id`, `name`, `primary_worktree_id`, `default_branch`, `created_at` | One row per registered repository. |
| `worktrees` | `id`, `project_id`, `origin` (`mounted` \| `managed`), `path`, `branch`, `created_by_code_session_id?` | Managed `path` is under `~/.singularity/worktrees/`. |
| `code_sessions` | `id`, `parent_code_session_id?`, `title`, `slug`, `lifecycle` (`collaborative` \| `consult`), `provider_profile_id`, `model`, `effort`, `autonomy_policy`, `code_mode` (`off` \| `on` \| `unsupported`), `status` (`active` \| `archived`), `brief_json?`, `linked_conversation_id?`, `linked_bot_id?` | Root sessions have a null parent. `linked_*` is set on the root a **Bot** launched. |
| `code_session_mounts` | `code_session_id`, `worktree_id`, `role` (`writer` \| `reader`) | One `writer` row per **Worktree** across all sessions. |
| `code_messages` | `id`, `code_session_id`, `counterpart_code_session_id?`, `author_kind` (`human` \| `bot` \| `provider`), `author_id?`, `content_md`, `blocks_json`, `created_at` | Provider rows have a null `author_id`. A parent/child message sets `counterpart_code_session_id` and appears in both transcripts. |

`sessions.bot_id` becomes nullable. A **Session** for a **Code Session** uses `context_type = code_session` and `context_id = code_sessions.id`.

`approvals` gains nullable `code_session_id`. `workspaces.settings_json` gains `codeSpawnPause` (default `8`) and optional `consultProviderProfileId` / `consultModel`.

---

## 11. v1 boundaries

- No non-git **Projects**.
- No **Routine** launches a **Code Session** directly.
- No cross-provider script runner. Code Mode is the **Driver**'s switch.
- No embedded terminal.
- No stored pull-request row, and no GitHub client other than `gh`.
- No second full-width title bar.
