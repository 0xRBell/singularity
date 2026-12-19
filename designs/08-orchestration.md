# Orchestration

Orchestration is a way of using the **Code Session** tree from [`07-code-sessions.md`](./07-code-sessions.md). It is not a new record type, not a workflow editor, and not a glossary entry named Orchestrator. That name stays the daemon's conversation router.

Any **Code Session** may propose a split and spawn children. A person may also nest a child by hand. The parent's transcript is the plan. There is no **Task** and no shared plan document ([ADR-0006](../docs/adr/0006-children-receive-a-brief.md)).

---

## 1. The tree

A child has one parent. It exchanges messages with that parent only. Siblings do not message each other. The parent carries anything one child needs another to know.

There is no maximum depth. A collaborative child may spawn its own children. A **Consult** may spawn children before it returns. Archiving or deleting a parent archives or deletes every descendant ([ADR-0005](../docs/adr/0005-managed-worktrees-follow-the-code-session.md)).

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

Example. You tell `@Builder` in a **Direct Chat**, "build feature xyz in project q." `@Builder` launches a root **Code Session** on that **Project** (registering the **Project** first if you approve). The chat keeps one card. The root proposes a split. You approve it once. Each collaborative child gets a **Brief** and a managed **Worktree**, and each opens its own pull request.

---

## 5. Shipping the work

Each collaborative child commits on its own branch and opens its own pull request through `gh`, inside the grant from §4.1. The parent leaves those branches apart.

A combined pull request happens only when you ask. The parent then takes a **Worktree** (creating a managed one if it does not already hold a writer), merges the named child branches there, and resolves conflicts in that **Worktree**. Child pull requests stay open until you close them.

A child that finishes or fails posts that result to the parent (summary, branch, pull-request URL when one exists, and what is left), releases its write lock, and stays in the tree with its **Worktree**. Archive follows [`07-code-sessions.md`](./07-code-sessions.md#33-archive-delete-reopen). A clean managed **Worktree** can be archived by the parent with no further prompt. Uncommitted work asks you once, listing every dirty **Worktree**.

---

## 6. Harness tool inside a Code Session

`singularity-harness` exposes `spawn_code_session` to a **Code Session**'s provider. One call submits the whole set of children and raises one **Approval** for that set.

- Collaborative entries in the set wait for that **Approval** unless the human is the caller or the parent is `code_loose`.
- **Consult** spawn does not raise an **Approval** under `code_default`.
- The tool refuses a target **Project** that is not registered. Registering a **Project** remains a human **Approval** on `register_project`.
- The tool refuses sibling messaging. A child calls it only to spawn its own children, or calls `message_code_session` with the parent id. A parent calls `message_code_session` with a child id.

`message_code_session` appends one message to both transcripts. It does not attach tool traces.
