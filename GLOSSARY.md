# Singularity

A local-first collaborative workbench where a human works alongside a team of persistent AI bots powered by bring-your-own-subscription agent providers.

## Language

### Actors & Conversations

**Workspace**:
The top-level environment containing all **Bots**, **Channels**, **Direct Chats**, **Projects**, **Worktrees**, **Agents**, **Routines**, **Services**, shared files, and **Attachments**.
_Avoid_: Project, vault, organization

**Actor**:
A human, **Bot**, **Routine**, **Service**, **Connector**, or **Harness** that can send messages, trigger actions, or author records.
_Avoid_: Agent, Code Session, sender, principal, entity

**Bot**:
A persistent AI teammate with its own identity, instructions, **Autonomy Policy**, home directory, memory, and default **Provider Profile**, participating in ongoing **Direct Chats** and **Channels**.
_Avoid_: Assistant, persona

**Direct Chat**:
A private one-to-one conversation between the human and a single **Bot**.
_Avoid_: DM, private chat, 1:1

**Channel**:
A shared conversation space where the human and multiple **Bots** collaborate together.
_Avoid_: Room, group chat, space

**Thread**:
A focused sub-conversation branched off a message inside a **Channel** or **Direct Chat**.
_Avoid_: Sub-chat, reply chain

**Attachment**:
A file a human uploads onto a message in a **Direct Chat**, **Channel**, or **Thread**.
_Avoid_: File, image, blob, upload

**Checklist**:
An agent-maintained list of work steps on an **Agent**, **Direct Chat**, **Channel**, or **Thread**, tracking progress from planned to completed.
_Avoid_: Todo, todo list, task list, plan doc

### Agents & Projects

**Agent**:
A durable, task-scoped fresh-context worker executed by a **Provider Profile**, optionally mounting one or more **Worktrees** for repository work or running without a repository for research, analysis, writing, or MCP workflows. It may be started directly by a human on a **Project**, spawned as a child of another **Agent**, dispatched and managed by a **Bot** (which can steer it, wake on its outcomes, and link it to a **Direct Chat**, **Channel**, or **Thread** for visibility without cluttering the Left Rail), or invoked by an external **Harness** over MCP.
_Avoid_: Code Session, Session, thread, chat, Consult, collaborative session, Managed Session

**Harness**:
An external MCP client application (such as Claude Desktop, Claude Code, Codex, Cursor, or Antigravity) that connects to Singularity's MCP server to create, resume, inspect, or cancel **Agents** and their **Runs**.
_Avoid_: Client, caller, external orchestrator, MCP connection

**Run**:
A single prompt execution within an **Agent**, producing streamed output and a terminal status, addressable by ID for polling, cancellation, or MCP resource subscription.
_Avoid_: Turn, job, task, invocation

**Agent Reference**:
A read-only pointer to an **Agent** attached to a single message in a **Direct Chat**, **Channel**, or **Thread** so a **Bot** can inspect its context.
_Avoid_: Code Session Reference, Link Code Session, linked session, pinned session

**Brief**:
The snapshot assignment a **Bot** or parent **Agent** writes when dispatching or spawning an **Agent**, specifying its goal, scope, constraints, acceptance check, and optional **Skills**.
_Avoid_: Handoff, handoff doc, task, plan doc

**Project**:
A git repository registered in a **Workspace**, with one or more **Worktrees**.
_Avoid_: Workspace, code workspace, folder

**Worktree**:
A working directory of a **Project** checked out at a single HEAD.
_Avoid_: Workspace, checkout, working copy

**Default Worktree**:
The mounted **Worktree** an **Agent** uses when matching a **Primary Pull Request**: the first managed mount, or the earliest mount if none is managed.
_Avoid_: Primary Worktree, primary mount

**Pull Request**:
A GitHub proposal to merge a branch. Singularity treats GitHub as the live source of its status.
_Avoid_: PR, merge request, change request

**Pull Request Binding**:
The persisted association of a **Pull Request** with the **Agent** that opened or updated it. The association survives refresh, archive, and removal of the **Agent's** managed **Worktrees**. A parent **Agent** surface may also show descendant bindings.
_Avoid_: bind_pr, session-PR link, PR attachment

**Primary Pull Request**:
The **Pull Request** whose glance status is shown on an **Agent** row. A human pin wins. Otherwise Singularity matches the **Default Worktree**, then falls back through that **Agent's** other bindings and, on a parent row, its descendants' bindings.
_Avoid_: main PR, current PR, notable PR

### Providers

**Driver**:
The integration layer for a specific underlying coding-agent runtime or protocol.
_Avoid_: Adapter, backend, engine

**Provider Profile**:
A configured account or subscription instance of a **Driver** that a **Bot** or **Agent** can run on.
_Avoid_: Account, provider instance, connection

**Session**:
The live process of a **Provider Profile** executing one **Direct Chat**, **Channel**, **Thread**, **Routine** run, or **Agent**.
_Avoid_: Code Session, context window, run

**Session Handoff**:
The transition of an ongoing conversation from one **Provider Profile** to another by rehydrating a fresh **Session** from the canonical conversation history.
_Avoid_: Provider switch, context transfer

**Session Rotation**:
The intentional transition of a **Bot**'s **Direct Chat**, **Channel**, or **Thread** off an aging **Session** onto a fresh **Session**, optionally distilling durable facts into the **Bot**'s memory and archiving the older transcript first.
_Avoid_: Context wipe, chat clear, hard reset, thread restart

**Working Memory**:
The ephemeral context a **Bot** needs for the current **Session**, including the live conversation and the bounded **Session Handoff** tail after rotation.
_Avoid_: Scratchpad, chat dump, transcript memory

**Semantic Memory**:
A **Bot**'s durable facts, user preferences, and architectural or domain invariants that remain true across conversations.
_Avoid_: Knowledge base, wiki, standing notes

**Procedural Memory**:
A **Bot**'s durable how-to workflows, verification steps, recurring pitfalls, and tool-usage patterns.
_Avoid_: Playbook dump, prompt template, SOP file

**Episodic Memory**:
A **Bot**'s dated record of a significant event, decision, or lesson, kept with temporal grounding and eligible for decay into Cold archive.
_Avoid_: Chat summary, Pull Request changelog, transcript, status snapshot

### Extensions

**User Layer**:
A personal, cross-harness extension directory on the host machine shared across agent tools and loaded read-only alongside **Workspace** and **Bot** configuration.
_Avoid_: Global config, home plugins, dotfiles

**Plugin**:
An installable, versioned bundle that contributes any combination of **MCP Servers**, **Skills**, hooks, and **Connectors**.
_Avoid_: Extension, add-on, module

**MCP Server**:
An external tool or resource server shared at the app level and made available to **Bots** and **Agents**.
_Avoid_: Tool server, integration

**Skill**:
A reusable instruction or procedure package that **Bots** and **Agents** can discover and follow.
_Avoid_: Playbook, prompt template, workflow

**Connector**:
An external bridge that links a third-party messaging or event platform into **Channels** or **Routines**.
_Avoid_: Integration, bridge, channel adapter

### Automation & Governance

**Routine**:
A scheduled or event-driven trigger that runs a deterministic check or wakes a **Bot**.
_Avoid_: Job, automation, cron task

**Memory Gardening**:
A scheduled or on-demand maintenance pass over a **Bot**'s memory files that consolidates duplicates, classifies notes into **Semantic Memory**, **Procedural Memory**, and **Episodic Memory**, archives completed, stale, or decayed items, enforces Hot memory budgets, and surfaces unresolved contradictions to the human.
_Avoid_: Memory cleanup, GC, memory compaction, cache purge

**Service**:
A supervised, always-on deterministic local process that **Bots** can create, monitor, and invoke without consuming LLM turns.
_Avoid_: Daemon, background job, microservice

**Autonomy Policy**:
A permission posture on a **Bot** or **Agent** governing which actions run automatically and which require an **Approval**.
_Avoid_: Permission mode, trust level, safety setting

**Approval**:
A pending human decision authorizing or denying a sensitive action requested by a **Bot** or an **Agent**.
_Avoid_: Confirmation, action card, permission prompt
