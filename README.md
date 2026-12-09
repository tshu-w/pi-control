# pi-control

pi-control is a [Pi](https://pi.dev) package that lets the agent control Pi through tool calls. It can resume sessions, navigate history, switch models, and run slash commands.

Ask for "my previous dev session" or "try another model from here", and the agent does it instead of asking you to type the slash command.

## Tools

| Tool | Actions |
|---|---|
| `sessions` | `info`, `search`, `resume`, `new`, `name`, `queue_message`, `reload` |
| `tree` | `list`, `search`, `labels`, `set_label`, `navigate`, `fork`, `compact` |
| `models` | `list`, `switch`, `consult` |
| `commands` | `list`, `run` |

## Runtime status

`sessions(action='info')` returns full runtime details, including context usage.

## Install

```bash
pi install git:github.com/tshu-w/pi-control
```

## Heads-up

pi-control's tools use `/pi-control-internal`, so it appears in the command list. Typing it does nothing.

`commands(action='run')` relies on a private Pi API. If Pi changes it, run the slash command yourself.

A command run this way runs in order with the other tool calls of the same message, sees its tool call as `ctx.toolCallId`, and its notices are the result, without a UI too; an error notice fails the call.

## Testing

```bash
npm install && npm test && npm run test:min-pi
```

`npm run test:min-pi` runs the tests again against the lowest Pi that `peerDependencies` allow, in a temporary copy, leaving `node_modules` and the lock file as they are; the type check runs against the latest Pi only, as Pi loads extensions without one. A change passes when both runs pass.

## License

[AGPL-3.0](LICENSE)
