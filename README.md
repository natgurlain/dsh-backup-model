<div align="center">

<img src="icon.svg" width="96" alt="">

# dsh-backup-model

**A backup for the model you run yourself.**<br>
When your model server can't be reached, DeepSeek Harness asks the backup you chose, says so in the chat, and goes back as soon as your own model answers.

[![npm](https://img.shields.io/npm/v/%40natgurlain%2Fdsh-backup-model?label=npm)](https://www.npmjs.com/package/@natgurlain/dsh-backup-model)
[![CI](https://github.com/natgurlain/dsh-backup-model/actions/workflows/ci.yml/badge.svg)](https://github.com/natgurlain/dsh-backup-model/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
![DSH](https://img.shields.io/badge/DSH-0.2.3--alpha.4-success)

[Privacy](#privacy-first) · [Quick start](#quick-start) · [When it switches](#when-it-switches) · [In the chat](#in-the-chat) · [Two different models](#two-different-models) · [Settings](#settings) · [Token counts](#token-counts)

</div>

---

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/chat-dark.png">
    <img src="docs/chat-light.png" width="640" alt="A DSH chat: a line above one answer says the backup model is answering because the main model can't be reached, and a line above the next says the main model is back">
  </picture>
  <br><sub>A test with two small servers called "home" and "away"</sub>
</p>

## Privacy first

**The plugin is off until you name a backup**, because the backup receives your conversation: every message, and the files, command output and images in it. If the backup is a cloud service and you run your own model to keep that text at home, a switch sends it out. The plugin does not ask each time; naming the backup is your permission.

If some models must never leave your server, do not give them a backup. Entries are per model.

## Quick start

In the DeepSeek Harness app, open **Plugins → Add plugin**, enter `@natgurlain/dsh-backup-model` and install. For `dsh web`:

```sh
dsh plugin --profile web add @natgurlain/dsh-backup-model
```

<details>
<summary><b>Install from a checkout</b></summary>

You need Node.js 24.9+ and pnpm.

```sh
git clone https://github.com/natgurlain/dsh-backup-model.git && cd dsh-backup-model
pnpm install && pnpm run build
dsh plugin --profile web add -w "@natgurlain/dsh-backup-model@link:$PWD"
```

</details>

Then name a model and its backup in the profile's own `cordis.patch.yml` (`~/.dsh/profiles/web/cordis.patch.yml`). Both must already work in DSH; use the provider and model ids you see there.

```yaml
- id: backup-model
  config:
    backups:
      - main: { provider: my-server, model: my-model }
        backup: { provider: my-cloud, model: big-model }
```

Restart DSH. Its log lists each backup that is on.

## When it switches

| What happened | What the plugin does |
|---|---|
| The server can't be reached: connection refused or reset, unknown host, no route, connect timeout | asks once more after a second, then the backup answers |
| The server is there but not ready: 502, 503, 504, or a model still loading | keeps asking for `patienceSeconds` (15), then the backup answers |
| The request was refused: bad key, invalid request, unknown model, rate limit (429), quota, conversation too long, content refused | never switches |
| You pressed stop | never switches |
| The answer had already started when the connection broke | that answer is never continued by the backup. DSH drops it and asks again, as always; only if the server is gone by then does the backup write a whole new answer |
| The server accepts the request but is slow to answer | never switches |
| An internal error (500) without a word about loading | never switches |

While the main model is down, chats do not wait for it. Every `checkSeconds` (30) the plugin asks it for a single token. Once it answers, the next request goes to it again.

The choice is made for each request, not for each chat. In a long turn, the backup may do some steps and your own model the rest. DSH's normal retries stay as they are: they see an answer, or your main model's own error.

## In the chat

A line appears above the backup's answer:

> **Backup model answering** my-server/my-model can't be reached, so my-cloud/big-model answers and receives this conversation.

It names the error too, and it comes once per turn. When your own model answers again, the chat says **Main model is back**. Subagents are covered, and the chat that started them shows the line as well. Neither line is ever sent to a model.

The model chosen for the chat is never touched. If DSH is closed or the plugin is removed during an outage, the chat simply continues with its own model.

If the backup can't help either, you get your main model's error with the reason added: `(The backup model my-cloud/big-model did not answer instead: …)`.

## Two different models

- **Conversation length.** If the conversation, plus some room for an answer, does not fit the backup, it is not sent, and the error says so. The plugin never shortens a chat for the backup's sake. The size is an estimate on the safe side.
- **Answer length.** The smaller of the two limits, and never more than the backup has room for.
- **Reasoning effort.** The closest one the backup offers: `xhigh` becomes `high` when that is its highest. Set `reasoningEffort` on the backup to choose it yourself.
- **Images.** If your new message has an image and the backup can't see images, it does not answer, and the error says so. Older images in the chat are left out, and the line in the chat mentions it.

DSH knows a model's limits from its provider settings. A wrong context window there makes a wrong decision here.

## Settings

All of them go under `config` as in the quick start.

| Key | Default | |
|---|---|---|
| `backups` | `[]` | off while empty; one entry per model |
| `backups[].main` | | `provider` and `model` you normally use; without `model`, every model of that provider. An entry naming the model wins. |
| `backups[].backup` | | `provider` and `model` that steps in; optional `reasoningEffort` |
| `patienceSeconds` | `15` | how long "not ready" (502, 503, 504, loading) is waited out; `0` switches at the first failure of any kind in the first two rows above |
| `checkSeconds` | `30` | while the main model is down, seconds between checks |
| `neverFor` | `[dreaming, session-title]` | background requests that never use the backup |

### Background requests

DSH and plugins mark requests that are not part of the conversation with a purpose. Those in `neverFor` fail as they would without this plugin:

- `dreaming`: [dsh-dreaming](https://github.com/natgurlain/dsh-dreaming) reading past sessions. It can wait for your server, and would send many conversations out at once.
- `session-title`: the chat's title. Not worth sending a chat out for.

Two others may use the backup, because the chat stops without them:

- `compaction`: the summary that shortens a long conversation.
- `auto-review`: DSH's check of a command before it runs. Add it to the list if only your own model should decide that.

Requests that belong to no open chat never use the backup, whatever their purpose, since nobody would see it.

## Token counts

DSH writes each answer to its log under the model the chat asked for, and a plugin can't change that. So the backup's answers carry your main model's name there, with the backup's true token numbers. Anything that reads only those entries counts the backup's tokens, and their cost, under your main model.

The plugin therefore adds its own entry to the log, `plugin:dsh-backup-model/usage`, with the model that really answered and its tokens. [dsh-token-usage](https://github.com/natgurlain/dsh-token-usage) 0.3.3 and later reads it and counts the tokens under the right model.

The checks while the main model is down are not in any chat's log. Each uses a few input tokens and one output token of your main model.

## Not yet

- A settings page. Backups are named in `cordis.patch.yml`.
- More than one backup per model.
- The lines in the chat for clients other than the DSH app and `dsh web`.

## Development

```sh
pnpm install
pnpm run typecheck
pnpm test             # on DSH's own llm service and session log
pnpm run build
pnpm run test:dsh     # a real DSH with its own home folder and two fake model servers
```

`src/failover.ts` explains why the switch sits around the model request and not in DSH's retry step.

## More DSH plugins

| | Plugin | What it does |
|---|---|---|
| <img src="https://github.com/natgurlain/dsh-browser-agent/blob/main/packages/browser/bridge-browser/icon.svg?raw=true" width="36" alt=""> | [**dsh-browser-agent**](https://github.com/natgurlain/dsh-browser-agent) | An AI agent for your real browser that asks before it acts |
| <img src="https://github.com/natgurlain/dsh-dreaming/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-dreaming**](https://github.com/natgurlain/dsh-dreaming) | Turns past sessions into reviewed, versioned memory while you're idle |
| <img src="https://github.com/natgurlain/dsh-token-usage/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-token-usage**](https://github.com/natgurlain/dsh-token-usage) | Where your tokens go, by day, model, project and session |
| <img src="https://github.com/natgurlain/dsh-remote/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-remote**](https://github.com/natgurlain/dsh-remote) | Work on a remote machine over SSH; keys and models stay local |
| <img src="https://github.com/natgurlain/dsh-free-web-search/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-free-web-search**](https://github.com/natgurlain/dsh-free-web-search) | `web_search` without paying for a search API |
| <img src="https://github.com/natgurlain/dsh-self-context/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-self-context**](https://github.com/natgurlain/dsh-self-context) | The agent keeps a working graph and folds finished steps, so long tasks fit in context |
| <img src="https://github.com/natgurlain/dsh-prompt-improver/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-prompt-improver**](https://github.com/natgurlain/dsh-prompt-improver) | An Improve button for the composer that knows your project's files |
| <img src="https://github.com/natgurlain/dsh-code-checker/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-code-checker**](https://github.com/natgurlain/dsh-code-checker) | Shows the agent the type errors and missing imports an edit introduced, right after the edit |
| <img src="https://github.com/natgurlain/dsh-health-check/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-health-check**](https://github.com/natgurlain/dsh-health-check) | One page showing whether models, plugins, SSH hosts and the browser work |
| <img src="https://github.com/natgurlain/dsh-approvals-relay/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-approvals-relay**](https://github.com/natgurlain/dsh-approvals-relay) | Approval cards that reach you, with Mac and phone notifications |
| <img src="https://github.com/natgurlain/dsh-dev-ports/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-dev-ports**](https://github.com/natgurlain/dsh-dev-ports) | Agents take ports from your machine's registry and hand you friendly URLs |
| <img src="https://github.com/natgurlain/dsh-queue-keeper/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-queue-keeper**](https://github.com/natgurlain/dsh-queue-keeper) | Queued messages survive restarts |

## License

[MIT](LICENSE) © 2026 Nat Gurlain
