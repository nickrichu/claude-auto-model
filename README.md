# claude-auto-model



https://github.com/user-attachments/assets/1ab9dc85-4a71-4d94-8892-3a234e8f7c6f



**Cursor Auto mode for Claude.**

Stop switching `/model` and `/effort` by hand: every prompt is sent to the model and effort it needs.

> Unofficial community plugin, not an Anthropic product. It uses Claude Code's function-hooks plugin API, which is early access and may change between releases. Built and tested on Claude Code 2.1.308 (this fork: 2.1.333).

_Demo_

<img width="371" height="415" alt="Screenshot 2026-10-22 at 3 52 46 PM" src="https://github.com/user-attachments/assets/62a60f26-7a65-4d7f-ad10-b7a80d63b6ba" />


## What it is

A Claude Code plugin (a "mod") that picks the model and the effort for each prompt you send:

- "What is 2+2?" → Sonnet, low effort
- "Add a test for this function" → Sonnet, medium effort
- "Design the sharding strategy for our event store" → Opus, high effort

It runs inside Claude Code itself. There is no server, proxy, or API key to set up: it uses your session's own login.

## Works with

| Where | Supported |
| --- | --- |
| Claude Desktop app, Code tab | ✅ |
| Claude Code CLI (`claude` in a terminal) | ✅ |
| claude.ai web chat, Desktop Chat tab | ❌ (not Claude Code) |

Both run the same Claude Code engine, so one user-scope install covers both. Requires a Claude Code version with the function-hooks `turn.step` event; tested on 2.1.308 (this fork: 2.1.333). 2.1.247 does not load it, so run `claude update` first.

## Why

Claude Code runs every prompt on one model and one effort until you change them. That leaves two bad defaults:

- **Always the big model:** simple questions burn Opus tokens and usage limits.
- **Always the small model:** hard tasks get a weaker answer unless you remember to switch.

Choosing per prompt by hand is friction most people skip. Model choice is one of the largest levers on token cost, and it should not depend on remembering a slash command.

## Inspiration

- **Cursor's Auto mode.** Cursor routes each request through [Cursor Router](https://cursor.com/blog/router), a classifier that sends simple tasks to cheaper models and complex ones to frontier models, and counts the cost of cache misses when it switches.
- **[anthropics/claude-code#43326](https://github.com/anthropics/claude-code/issues/43326).** "Auto-select model and effort level based on task complexity", a long-standing feature request. The thread notes that a `UserPromptSubmit` settings hook cannot change a running session's model. A function-hooks mod can, through the `turn.step` event.

This plugin is a local, open take on the same idea: a small classifier and a routing table you control.

## How it works

> This fork (nickrichu/claude-auto-model) replaces upstream's three fixed tiers with a free choice of model and effort, adds two override rules, and routes subagents. Upstream: [danniely/claude-auto-model](https://github.com/danniely/claude-auto-model).

1. **Classify.** On each prompt, Haiku answers with a model family (`haiku`, `sonnet`, `opus`, `fable`) and an effort (`low` to `max`), chosen separately, plus two flags: `approve` (the message approves or launches something already proposed) and `outcome` (it reads the results of a test or run that drives a decision). `same` keeps the previous route for a short follow-up. Fable is reserved for critical work, where a mistake is costly or hard to undo, including the review before a run that spends data or results that cannot be reused. Fable needs two signals: the classifier must name it and add the `critical` flag; either alone routes to Opus.
2. **Latest models.** Routes name a family alias, which Claude Code resolves to that family's latest model, so a new release is picked up with no change here.
3. **Override rules.** Your own turns never route below the floor (default `sonnet · medium`), so a question you rely on gets a detailed, careful answer; Haiku is left to subagents doing mechanical steps. An approval or launch never routes below the turn before it. An outcome read routes to at least the outcome floor (default `opus · high`). The review before a run that spends data or results that cannot be reused counts as critical and goes to Fable.
4. **Subagents.** A subagent spawned without a named model is routed by its brief (model at spawn, effort on each request). A named model, a fork, a resumed run and a workflow's agents keep what they were given.
5. **Keep the cache.** A cheaper model reads none of the prompt cache the current one has warmed, so above 40k context tokens the model is not downgraded; only the effort changes.

If the classifier fails, the previous route is kept; with no previous route, the session's own model and effort are used. Every decision is kept (the newest 2,000) for `/auto-model log`.

## How to run it

### 1. Update Claude Code

The plugin needs a recent Claude Code. It is tested on 2.1.308 (this fork: 2.1.333); 2.1.247 installs it but does not load it.

```bash
claude update
```

```bash
claude --version
```

### 2. Install

From a shell:

```bash
claude plugin marketplace add nickrichu/claude-auto-model
```

```bash
claude plugin install auto-model@claude-auto-model
```

Or at the prompt of a Claude Code terminal session:

```
/plugin marketplace add nickrichu/claude-auto-model
/plugin install auto-model@claude-auto-model
```

It installs at the **user** scope by default. In the desktop app itself: click **+** next to the prompt box → **Plugins** → **Add marketplace** with `nickrichu/claude-auto-model` → **Add plugin**.

### 3. Use Claude as usual

Open a new session (Claude Desktop Code tab or `claude` in a terminal) and type prompts as you normally would. The routed model shows above the prompt:

```
auto · sonnet · low → sonnet-5-5
```

The Desktop header keeps showing the session's own model; the line above the prompt is what each turn actually used.

### 4. Tune it

| Command | What it does |
| --- | --- |
| `/auto-model status` | Settings and the last 10 routed turns |
| `/auto-model log [n]` | The last n (default 20) routing decisions |
| `/auto-model floor <model> <effort>` | The floor for your own turns, e.g. `/auto-model floor sonnet high` |
| `/auto-model outcome <model> <effort>` | The floor for outcome reads, e.g. `/auto-model outcome opus xhigh` |
| `/auto-model subagents on` / `off` | Route subagents that name no model, or leave them alone |
| `/auto-model keep <tokens>` | Context size above which the model is not downgraded |
| `/auto-model on` / `off` | Turn routing on or off |
| `/auto-model reset` | Back to the defaults |

Models: `haiku`, `sonnet`, `opus`, `fable` (each the latest of its family), or a full `claude-…` id. Efforts: `low`, `medium`, `high`, `xhigh`, `max`.

## Limits

- Every prompt costs one Haiku call, billed to your own usage.
- Switching models mid-conversation rewrites the prompt cache on the new model.
- The classifier is a prompt, not a trained router: it reads the message, not the outcome.

## Develop

```bash
claude --plugin-dir .
```

```bash
claude plugin test .
```

## License

MIT
