# Singularity owns the Code Session tree

**Code Sessions** nest, switch model and effort, and get launched by **Bots** across Claude, Codex, and the other subscriptions users already have. Singularity owns **Projects**, **Worktrees**, and the **Code Session** tree, and executes each **Code Session** through an ACP **Provider Profile**.

## Considered Options

- **Direct model API for Code only**: Programmatic tool calling would be the same on every provider, and Code would leave the bring-your-own-subscription model in [ADR-0002](./0002-acp-first-provider-architecture.md).
- **Thin UI over provider-native sessions**: Each **Driver**'s own subagents and Code Mode would be the tree. That tree would differ per provider and would be invisible to **Bots**.
- **Singularity-owned tree, ACP execution (chosen)**: One tree for every provider. Provider-native Code Mode is turned on when a **Driver** has it.

## Consequences

- Parent and child **Code Sessions**, and the link from a **Bot**, are Singularity records. There is one **Code Session** type ([ADR-0011](./0011-one-code-session-type.md)).
- The transcript belongs to Singularity, so a **Code Session** can later move to another **Provider Profile** with a **Session Handoff**. The live ACP **Session** still belongs to one provider subprocess.
- Claude Code Mode saves tokens only on **Drivers** that implement it. v1 does not add a cross-provider script runner.
