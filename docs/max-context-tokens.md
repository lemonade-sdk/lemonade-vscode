# `lemonade.maxContextTokens`: cap the context window VS Code sees

## Summary

A new setting, `lemonade.maxContextTokens`, lowers the context window that the
extension advertises to VS Code. VS Code compacts a conversation when it nears
the advertised window, so a lower number means earlier, cheaper compaction.
Nothing changes on the server, and the setting is empty (off) by default.

```json
"lemonade.maxContextTokens": 262144
```

With the extension's 64,000-token output allowance, that advertises a
262,144-token window and leaves VS Code about 198,000 tokens for the prompt.

## The problem

The extension tells VS Code each model's window, taken from the server's
`context_length` in `/models`. VS Code decides when to summarise ("compact")
the conversation from that number. When the server reports a very large window,
an agent session can grow far past the size where it is still pleasant to use.

For some backends the user cannot lower that window:

- **Loom.** The context size is fixed by a named preset in the model card
  (`chat-1m`, `chat-128k`, `chat-32k`, `chat-4x8k` for the model we used). There
  is no 256K or 512K preset. In the Lemonade source we checked, the Loom
  backend does not use the `ctx_size` option (`uses_ctx_size` is false), so
  `ctx_size` in `recipe_options.json` is read but dropped, and the model still
  reports 1,048,576. `--preset` cannot be overridden through custom arguments.
- Any other backend or cloud model that reports a window larger than the user
  wants to work with.

Picking a smaller preset is not a good substitute: the smaller Loom presets also
cut the number of simultaneous requests and the cache capacity.

## Why a large window hurts in practice

Measured on a 95B mixture-of-experts model served by Loom on a single machine
(prefill about 1,300 to 1,900 tokens/s, decode about 40 tokens/s):

- **Every agent turn re-sends the whole conversation.** When the server's prompt
  cache cannot cover all of it, the uncached part is read again. At a 510K-token
  context, each turn re-read about 28K new tokens and took about 22 s to start.
- **Compaction at the top of the window is very slow.** A compact of a 293K
  prompt took 8 minutes. A compact of a 795K prompt took 13 to 16 minutes: about
  10 minutes before the first token and then the summary. That is long enough to
  hit client-side limits. In our run a second, identical request was sent
  after about 10 minutes, which slowed both, and later abandoned the compaction
  with `compaction summarizer did not settle within 1200s`.
- **Quality.** It is widely reported that models get less reliable at precise
  work, such as exact edits and well-formed tool-call JSON, as the context fills
  with old tool output. We did not measure this for the model above, so treat it
  as a motivation, not a result.

Compacting at around 200K tokens instead of 800K reads about 4 times less,
which in our setup is roughly 3 to 4 minutes instead of 13 (an estimate scaled
from the measured read speed).

## What it does

- `lemonade.maxContextTokens` (integer, minimum 1024, default empty) is a cap on
  the window, counting input plus output.
- A model that reports a larger window is advertised as exactly the cap. The
  prompt allowance is the cap minus the output allowance, using the same rule as
  before (up to 64,000 tokens, at most half the window).
- A model that reports a smaller window keeps it. A model whose window is
  unknown keeps the existing fallback behaviour. An empty, zero, negative or
  non-numeric value means no cap.
- Changing the setting refreshes the model list, so it applies without
  reloading VS Code.

## What it does not do

- It does not change the server's real context. The server still allows its full
  window; the cap only changes when VS Code decides to compact. A client that
  does not compact on its own can still send more.
- It does not truncate anything. If VS Code's own compaction threshold or
  settings differ, compaction may still start before or after the cap.

## Code

- `capContextLength` in `src/modelContext.ts` is a pure function, unit-tested
  without VS Code.
- `resolveConfiguredMaxContextTokens` in `src/provider.ts` reads the setting and
  is applied where the advertised window is computed.
- The setting is declared in `package.json` and listed in the README.
- Tests: two unit tests for `capContextLength`, and one provider test that a 1M
  window is advertised as 262,144 while a 131,072 window is unchanged.
