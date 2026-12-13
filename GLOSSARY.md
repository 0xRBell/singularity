# Singularity

A local-first collaborative workbench where a human works alongside a team of persistent AI bots powered by bring-your-own-subscription agent providers.

## Language

### Actors & Conversations

**Workspace**:
The top-level environment containing all **Bots**, **Channels**, **Direct Chats**, **Routines**, **Services**, and shared files.
_Avoid_: Project, vault, organization

**Actor**:
Any participant capable of sending messages, triggering actions, or authoring records—specifically a human, **Bot**, **Routine**, **Service**, or **Connector**.
_Avoid_: Sender, principal, entity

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

### Providers

**Driver**:
The integration layer for a specific underlying coding-agent runtime or protocol.
_Avoid_: Adapter, backend, engine

**Provider Profile**:
A configured account or subscription instance of a **Driver** that a **Bot** can run on.
_Avoid_: Account, provider instance, connection

**Session**:
An active runtime conversation state binding a **Bot** and a **Provider Profile** to a specific **Direct Chat**, **Channel**, **Thread**, or **Routine** run.
_Avoid_: Context window, run, process

**Session Handoff**:
The transition of an ongoing conversation from one **Provider Profile** to another by rehydrating a fresh **Session** from the canonical conversation history.
_Avoid_: Provider switch, context transfer

### Extensions

**Plugin**:
An installable, versioned bundle that contributes any combination of **MCP Servers**, **Skills**, hooks, and **Connectors**.
_Avoid_: Extension, add-on, module

**MCP Server**:
An external tool or resource server shared at the app level and made available to **Bots**.
_Avoid_: Tool server, integration

**Skill**:
A reusable instruction or procedure package that **Bots** can discover and follow.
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
A **Bot**'s permission posture governing which actions execute automatically and which require human **Approval**.
_Avoid_: Permission mode, trust level, safety setting

**Approval**:
A pending human decision authorizing or denying a sensitive action requested by a **Bot**.
_Avoid_: Confirmation, action card, permission prompt
