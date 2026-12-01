# Changelog

## 0.2.0

### Move a launch to mode

`mode` is how long the child stays open. It replaces the launch fields `interactive` and `persistent`, and the role fields `auto-exit` and `interactive`.

- `task` exits when the work settles and returns the result to the parent. This is the default.
- `interactive` stays open. Finish it with `/rex-done`. The result returns to the parent. After 5 minutes idle, the parent receives one reminder. The next reminder waits until the child is active again and then idle for another 5 minutes.
- `specialist` stays open for `rex_agent_send`.

Set `mode` and leave the old fields unset. When both are present, `mode` wins.

Map an old launch or role like this:

- `persistent` set to `true` becomes `specialist`.
- Otherwise `interactive` set to `true`, or `auto-exit` set to `false`, becomes `interactive`.
- `auto-exit` set to `true` without `interactive` becomes `task`.
- No old fields means `task`.

A launch that sets `persistent` or `interactive` and omits `mode` includes one deprecation line in the result.

### Choose a model from the role task

`scout` is `recon`. `worker` is `coding`. `reviewer` is `review`. `planner` is `architecture`. `qa` and `docs` stay valid. A category with no configured models uses the parent model.

Resolution stops at the first hit:

1. This call's `model`. `task:<category>` reads `models.tasks`. Any other string is a model id.
2. The role `model`, in the same two forms.
3. `models.agents.<role>`, in the same two forms.
4. The role's `task` category.
5. The parent model.

`models.default` is not part of this order.

Thinking uses this call's `thinking`, then `models.tasksThinking` for the category selected above, then the role `thinking`, then the parent thinking level.

`/rex-plan` does not pass `model` for the scout step. Scout's category is `recon`.
