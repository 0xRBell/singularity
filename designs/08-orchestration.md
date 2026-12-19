# Orchestration

Orchestration is a way of using the **Code Session** tree from [`07-code-sessions.md`](./07-code-sessions.md). It is not a new record type, not a workflow editor, and not a glossary entry named Orchestrator. That name stays the daemon's conversation router.

This document is the Phase 7 spec. It depends on Phase 6. Root **Code Sessions**, **Projects**, **Worktrees**, the Code surface, and **Bot** launch of a root already exist. Phase 7 adds children.

Any **Code Session** may propose a split and spawn children. A person may also nest a child by hand. The parent's transcript is the plan. There is no **Task** and no shared plan document ([ADR-0006](../docs/adr/0006-children-receive-a-brief.md)).

This follows [ADR-0004](../docs/adr/0004-singularity-owns-the-code-session-tree.md), [ADR-0005](../docs/adr/0005-managed-worktrees-follow-the-code-session.md), and [ADR-0006](../docs/adr/0006-children-receive-a-brief.md). Vocabulary is [`GLOSSARY.md`](../GLOSSARY.md).

---

## 1. The tree

A child has one parent. It exchanges messages with that parent only. Siblings do not message each other. The parent carries anything one child needs another to know.

There is no maximum depth. A collaborative child may spawn its own children. A **Consult** may spawn children before it returns. Archiving or deleting a parent archives or deletes every descendant ([ADR-0005](../docs/adr/0005-managed-worktrees-follow-the-code-session.md)).

A child can be archived alone. The parent stays. A parent may archive a descendant whose managed **Worktree** is clean, with no further prompt. Uncommitted work asks you once, listing every dirty **Worktree**.

Giving a child the primary checkout is explicit. The write lock moves to that child until the child finishes or is archived.

Model, effort, **Session Handoff**, and **Autonomy Policy** stay on the session that changed. None of those changes propagate to children. Loosening a parent does not loosen its children. Handoff of one **Code Session** does not hand off its children.

### 1.1 Unattended spawn pause

Depth is not capped. A chain of child spawns with no human **Approval** and no human message pauses after `workspaces.settings_json.codeSpawnPause` spawns (default `8`) and asks to continue. An **Approval** or a human message resets the count. A child you spawn yourself counts as that human action and resets the count.

**Stop** in one **Code Session** stops that turn. **Stop children** cancels descendant turns and leaves the parent running. **Stop All** cancels every live turn in the **Workspace**.

---

## 2. Collaborative children and Consults

| | Collaborative child | **Consult** |
| --- | --- | --- |
| Run | Stays available until you archive it. | Ends by returning one result to its parent. The record remains until archive. |
| **Worktree** | Always receives a new managed **Worktree** on the **Project** it is changing. | None. Mounts the parent's **Worktrees** read-only. |
| Provider, model, effort | Inherits the parent. Each can be overridden, including a different **Provider Profile**. | Uses the **Workspace** consult default when one is set. Otherwise inherits the parent. Either way, overridable on that **Consult**. |
| Git | May commit, push, and open a pull request inside the spawn grant. | Does not commit, push, or open a pull request. |
| Children | Allowed. | Allowed before it returns. |

The base branch for a collaborative child's managed **Worktree** is the base in its **Brief**. If the **Brief** omits one, the base is the **Project**'s default branch. The parent's dirty primary checkout is not copied.

A **Consult**'s result is one message to the parent. Completion of a collaborative child, and failure of either kind, also always notify the parent. Any other update is the child's choice. The parent decides whether a message you typed to the parent should be sent to a child. The child decides when to notify the parent, except for completion and failure.

A message that is actually sent is stored once and shown in both transcripts (`counterpart_code_session_id` in [`07-code-sessions.md`](./07-code-sessions.md#10-records)).

The parent's provider does not receive a child's tool calls. It sees the **Brief** it wrote and the messages that were sent. The card shows running, waiting, and pull-request status. Opening the child shows the tool trace.

---

## 3. The Brief

When a child is spawned, it receives a **Brief** stored on that **Code Session** and injected into its opening context. The **Brief** holds:

- the goal
- the **Project** and base branch
- constraints, including paths or **Projects** to stay out of
- the acceptance check
- a copy of any shared decisions that child needs

Those copies stay as they were at spawn. Later changes arrive as messages from the parent. Children do not read a living plan document. **Brief** is not a **Session Handoff**.

You can edit the **Brief** before a child you spawn yourself is started. After the child has started, changes go out as messages.

---

## 4. Who spawns

### 4.1 The model proposes a split

The built-in pattern is: the parent breaks the work into implementation tasks, posts the split, and waits for a single **Approval** before it spawns that set of collaborative children. The **Approval** lists each child's title, **Project**, base, and **Brief**.

That **Approval** is also the grant for those children to commit, push, and open or update pull requests on the branches named in the split. It does not allow force-push, pushing the default branch, or touching a **Project** outside the split. Anything beyond the grant still asks under the child's **Autonomy Policy**.

A **Consult** starts without an **Approval** under `code_default`. A parent you have set to `code_loose` may spawn the implementation children without that **Approval**. The publish grant still does not include force-push, the default branch, or a **Project** outside the split. The unattended spawn pause still applies.

### 4.2 You spawn a child

From a **Code Session** you can add a child without waiting for the model. You choose collaborative or **Consult**, edit the **Brief**, and you may override **Provider Profile**, model, and effort. A collaborative child still gets a managed **Worktree**. A **Consult** does not.

Your spawn skips the split **Approval**. It still cannot force-push, push the default branch, or leave the **Projects** you named.

### 4.3 A Bot

A **Bot** does not get a second spawn tool. It launches a root **Code Session** ([`07-code-sessions.md`](./07-code-sessions.md#8-harness-tools)) and steers it. The root proposes the split, or you add children yourself. Steering does not change a child's provider settings.

`steer_code_session` reaches any session in a tree that **Bot** launched. `read_code_session` returns status, **Brief**, latest parent/child messages, and pull-request status. It does not return the child's tool stream.

Example. You tell `@Builder` in a **Direct Chat**, "build feature xyz in project q." `@Builder` launches a root **Code Session** on that **Project** (registering the **Project** first if you approve). The chat keeps one card. The root proposes a split. You approve it once. Each collaborative child gets a **Brief** and a managed **Worktree**, and each opens its own pull request.

---

## 5. Shipping the work

Each collaborative child commits on its own branch and opens its own pull request through `gh`, inside the grant from §4.1. The parent leaves those branches apart.

A combined pull request happens only when you ask. The parent then takes a **Worktree** (creating a managed one if it does not already hold a writer), merges the named child branches there, and resolves conflicts in that **Worktree**. Child pull requests stay open until you close them.

A child that finishes or fails posts that result to the parent (summary, branch, pull-request URL when one exists, and what is left), releases its write lock, and stays in the tree with its **Worktree**. Archive follows [`07-code-sessions.md`](./07-code-sessions.md#33-archive-delete-reopen) and §1 of this document. A clean managed **Worktree** can be archived by the parent with no further prompt. Uncommitted work asks you once, listing every dirty **Worktree**.

---

## 6. Harness tool inside a Code Session

`singularity-harness` exposes `spawn_code_session` to a **Code Session**'s provider. One call submits the whole set of children and raises one **Approval** for that set.

- Collaborative entries in the set wait for that **Approval** unless the human is the caller or the parent is `code_loose`.
- **Consult** spawn does not raise an **Approval** under `code_default`.
- The tool refuses a target **Project** that is not registered. Registering a **Project** remains a human **Approval** on `register_project`.
- The tool refuses sibling messaging. A child calls it only to spawn its own children, or calls `message_code_session` with the parent id. A parent calls `message_code_session` with a child id.

`message_code_session` appends one message to both transcripts. It does not attach tool traces.

---

## 7. Tree UX

The tree uses the same Code surface as Phase 6. Follow [`06-ui-ux-design.md`](./06-ui-ux-design.md): floating panes, hairline borders, quiet status, Light and Dark. The parent canvas stays the plan. A child is one click away.

```text
┌──────────────────────────────────────────────────────────────────────────┐
│ ┌────────────────────┐                                                   │
│ │ ● ● ●              │   singularity / fix-auth            [Stop] [≡ ◫] │
│ │ ✦ Singularity      │   ─────────────────────────────────────────────  │
│ │ [ Bots | Code ]    │   transcript                                      │
│ │ ────────────────── │   ┌──────────────────────────────────────────┐   │
│ │  Approvals         │   │ children  ● api   ○ tests   waiting     │   │
│ │                    │   └──────────────────────────────────────────┘   │
│ │  PROJECTS        + │   composer                                        │
│ │   singularity      │                                                   │
│ │     ● fix-auth     │   Inspector: selected Worktree                    │
│ │       ○ api        │   files · diff · PR status                        │
│ │       ○ tests      │                                                   │
│ │     ○ Archived     │                                                   │
│ └────────────────────┘                                                   │
└──────────────────────────────────────────────────────────────────────────┘
```

- The Code rail nests children under their parent. Running, waiting, and pull-request status stay on the row. Archived descendants sit with the parent in Archived.
- The parent canvas shows a compact children strip: title, kind (collaborative or **Consult**), running / waiting, and pull-request status. Opening a child replaces the canvas with that child's transcript.
- A parent/child message appears in both transcripts as one quiet counterpart line, with a control that opens the other session. Tool traces stay in the child.
- Manual spawn opens a **Brief** editor before the child starts: goal, **Project**, base, constraints, acceptance, collaborative or **Consult**, and optional provider overrides.
- A split **Approval** is one card. It lists every proposed child with title, **Project**, base, and **Brief**. Approve starts that set. Deny leaves the parent waiting with the split still in the transcript.
- The **Bot** card nests children under the root with the same running / waiting / pull-request status. Pending tree **Approvals** show on the card. Opening a child opens that **Code Session**.
- **Stop children** sits beside **Stop** on a parent that has live descendants.

---

## 8. Phase 7

Implement this document on top of Phase 6. Do not reopen the root **Code Session** surface except to nest the tree into it.

**Depends on:** Phase 6 done as specified in [`07-code-sessions.md`](./07-code-sessions.md#12-phase-6).

**Read:** this document, [`07-code-sessions.md`](./07-code-sessions.md), [`05-persistence-and-daemon-api.md`](./05-persistence-and-daemon-api.md), [`06-ui-ux-design.md`](./06-ui-ux-design.md), [ADR-0004](../docs/adr/0004-singularity-owns-the-code-session-tree.md), [ADR-0005](../docs/adr/0005-managed-worktrees-follow-the-code-session.md), [ADR-0006](../docs/adr/0006-children-receive-a-brief.md).

**Uses from Phase 6:** `parent_code_session_id`, `lifecycle`, `brief_json`, `counterpart_code_session_id`, reader/writer mounts, archive/delete of one session, root **Bot** card, `steer_code_session`, `read_code_session`.

### 8.1 Milestones

Run these in order. A later milestone starts after the previous one is usable. The first milestone is the tree UX you can try by hand.

1. **Manual children.** From a **Code Session**, add a collaborative child or a **Consult**. Edit the **Brief** before start. Inject the **Brief**. Nest the child in the rail and on the parent canvas. Parent/child messages show in both transcripts. A collaborative child gets a managed **Worktree**. A **Consult** mounts the parent read-only and returns one result.
2. **Model-proposed split.** `spawn_code_session` submits a set. One **Approval** lists every child and grants publish on the named branches. `code_loose` skips that **Approval**. `message_code_session` is the only parent/child channel. Sibling messaging is refused.
3. **Tree controls and shipping.** Nested **Bot** card. `steer_code_session` and `read_code_session` work on any session in the tree. **Stop children**. Unattended spawn pause. Descendant archive. Each collaborative child opens its own pull request. A combined pull request happens only when you ask.

### 8.2 Done when

- You can nest a child by hand, edit its **Brief**, watch it from the parent, and open its transcript.
- A parent can propose a split, you can approve that set once, and each collaborative child can open its own pull request inside the grant.
- A **Consult** returns one result and does not commit, push, or open a pull request.
- The **Bot** card shows the tree. **Stop children**, spawn pause, and descendant archive work.
- `mise exec -- pnpm build`, `mise exec -- pnpm typecheck`, and `mise exec -- pnpm test` pass. UI changes are checked in Light and Dark against [`06-ui-ux-design.md`](./06-ui-ux-design.md) and §7 of this document.
