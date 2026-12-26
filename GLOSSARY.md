# Singularity

A local-first collaborative workbench where a human works alongside a team of persistent AI bots powered by bring-your-own-subscription agent providers.

## Language

### Actors & Conversations

**Workspace**:
The top-level environment containing all **Bots**, **Channels**, **Direct Chats**, **Projects**, **Worktrees**, **Code Sessions**, **Routines**, **Services**, shared files, and **Attachments**.
_Avoid_: Project, vault, organization

**Actor**:
A human, **Bot**, **Routine**, **Service**, or **Connector** that can send messages, trigger actions, or author records.
_Avoid_: Code Session, sender, principal, entity

**Bot**:
A persistent AI teammate with its own identity, instructions, **Autonomy Policy**, home directory, and default **Provider Profile**.
_Avoid_: Agent, assistant, persona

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
An agent-maintained list of work steps on a **Code Session**, **Direct Chat**, **Channel**, or **Thread**, tracking progress from planned to completed.
_Avoid_: Todo, todo list, task list, plan doc

### Code

**Project**:
A git repository registered in a **Workspace**, with one or more **Worktrees**.
_Avoid_: Workspace, code workspace, folder

**Worktree**:
A working directory of a **Project** checked out at a single HEAD.
_Avoid_: Workspace, checkout, working copy

**Code Session**:
Durable coding work executed by a **Provider Profile** and mounting any number of **Worktrees**. It may be a child of another **Code Session** or managed by a **Bot** (which can dispatch, steer, and wake on its outcomes, and link it to a **Direct Chat**, **Channel**, or **Thread** for visibility, which can be unlinked without affecting the **Bot** link).
_Avoid_: Session, thread, chat, Consult, collaborative session, Managed Session

**Code Session Reference**:
A read-only pointer to a **Code Session** attached to a single message in a **Direct Chat**, **Channel**, or **Thread** so a **Bot** can inspect its context.
_Avoid_: Link Code Session, linked session, pinned session

**Brief**:
The snapshot assignment a **Bot** or parent **Code Session** writes when dispatching or spawning a **Code Session**, specifying its goal, scope, constraints, acceptance check, and optional **Skills**.
_Avoid_: Handoff, handoff doc, task, plan doc

**Default Worktree**:
The mounted **Worktree** a **Code Session** uses when matching a **Primary Pull Request**: the first managed mount, or the earliest mount if none is managed.
_Avoid_: Primary Worktree, primary mount

**Pull Request**:
A GitHub proposal to merge a branch. Singularity treats GitHub as the live source of its status.
_Avoid_: PR, merge request, change request

**Pull Request Binding**:
The persisted association of a **Pull Request** with the **Code Session** that opened or updated it. The association survives refresh, archive, and removal of the session's managed **Worktrees**. A parent **Code Session** surface may also show descendant bindings.
_Avoid_: bind_pr, session-PR link, PR attachment

**Primary Pull Request**:
The **Pull Request** whose glance status is shown on a **Code Session** row. A human pin wins. Otherwise Singularity matches the **Default Worktree**, then falls back through that session's other bindings and, on a parent row, its descendants' bindings.
_Avoid_: main PR, current PR, notable PR

### Providers

**Driver**:
The integration layer for a specific underlying coding-agent runtime or protocol.
_Avoid_: Adapter, backend, engine

**Provider Profile**:
A configured account or subscription instance of a **Driver** that a **Bot** or **Code Session** can run on.
_Avoid_: Account, provider instance, connection

**Session**:
The live process of a **Provider Profile** executing one **Direct Chat**, **Channel**, **Thread**, **Routine** run, or **Code Session**.
_Avoid_: Code Session, context window, run

**Session Handoff**:
The transition of an ongoing conversation from one **Provider Profile** to another by rehydrating a fresh **Session** from the canonical conversation history.
_Avoid_: Provider switch, context transfer

### Extensions

**User Layer**:
A personal, cross-harness extension directory on the host machine shared across agent tools and loaded read-only alongside **Workspace** and **Bot** configuration.
_Avoid_: Global config, home plugins, dotfiles

**Plugin**:
An installable, versioned bundle that contributes any combination of **MCP Servers**, **Skills**, hooks, and **Connectors**.
_Avoid_: Extension, add-on, module

**MCP Server**:
An external tool or resource server shared at the app level and made available to **Bots** and **Code Sessions**.
_Avoid_: Tool server, integration

**Skill**:
A reusable instruction or procedure package that **Bots** and **Code Sessions** can discover and follow.
_Avoid_: Playbook, prompt template, workflow

**Connector**:
An external bridge that links a third-party messaging or event platform into **Channels** or **Routines**.
_Avoid_: Integration, bridge, channel adapter

### Automation & Governance

**Routine**:
A scheduled or event-driven trigger that runs a deterministic check or wakes a **Bot**.
_Avoid_: Job, automation, cron task

**Service**:
A supervised, always-on deterministic local process that **Bots** can create, monitor, and invoke without consuming LLM turns.
_Avoid_: Daemon, background job, microservice

**Autonomy Policy**:
A permission posture on a **Bot** or **Code Session** governing which actions run automatically and which require an **Approval**.
_Avoid_: Permission mode, trust level, safety setting

**Approval**:
A pending human decision authorizing or denying a sensitive action requested by a **Bot** or a **Code Session**.
_Avoid_: Confirmation, action card, permission prompt
