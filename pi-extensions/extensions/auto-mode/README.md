# Auto mode

Model selection without a hardcoded model list. It never names a model: it reads whatever Pi's registry reports as available, so models added by a Pi update or a new `/login` are picked up without editing anything.

It has three modes for your main session, plus routing for background agents:

| Mode | What it does |
|---|---|
| `latest` (default) | Keeps the model you picked and moves it to the newest version of its own family when one appears (`gpt-6.2-sol` → `gpt-6.3-sol`, never to a different family). Checks at session start and after compaction, when the prompt cache is cold anyway. Your thinking level is kept. |
| `route` | Picks the model and thinking level for every prompt (below). On your usage this saved little: long sessions on hard work dominate, and those should stay on a strong model. Most useful with pay-per-token keys and many short tasks. |
| `off` | Does nothing. |

**Background agents** (the mini-agents extension) with no explicit or saved model get one picked from their purpose: a cheap model for lookups and listings, a strong one for reviews and debugging. They start with a fresh context, so there's no cache to lose and the savings are real. Blocks and favorites apply. Turn it off with `"subagents": false`.

## Use

```text
/auto latest   newest version of your model (default)
/auto on       route every prompt
/auto off      do nothing
/auto          status
/auto prefer                       list favorites
/auto prefer add *-astra* *luna*   save favorites (globs)
/auto prefer remove *luna*
/auto prefer clear
/auto deny                         list blocked models
/auto deny add *-preview* *luna*   never use these (globs); shows what they match now
/auto deny remove *luna*
/auto deny clear
/auto deny add *Claude Sonnet*, *luna*   commas separate patterns that contain spaces
/auto why      the last pick and the reasons for it
/auto stats    learned per-model outcomes
/auto reset    forget them
```

### CLI flags (one run only, never saved)

```bash
pi --auto                                   # on for this run
pi --auto --auto-prefer "*-astra*,*luna*"   # extra favorites for this run
pi --auto --auto-deny "*-preview*"          # extra blocks for this run
pi --auto --auto-providers openai-codex     # only these providers
pi --auto --auto-budget frugal              # frugal | balanced | max
```

`/auto off` during a `--auto` run turns it off for the rest of that run.

### Footer

```text
auto ● strong  gpt-6.2-astra · high       routed: tier, model, thinking level
auto ● strong  gpt-6.2-astra · xhigh ↑    thinking raised after repeated tool errors
auto ○ ready   gpt-6.2-sol · medium       on, no prompt routed yet
auto ⏸ manual  gpt-6.2-sol · medium       paused by your /model choice; /auto on (or a new session) resumes
```

In latest mode the footer shows `auto ⇡ latest  gpt-6.2-sol · high`.

The tier is colored (fast green, default accent, strong yellow) and the thinking level uses the theme's thinking colors. With `stickyProvider: false` the model shows its provider. Nothing is shown while auto mode is off.

## Thinking level

Auto mode sets the thinking level with the model: `fast` → low, `default` → medium, `strong` → high (change these with `thinking` in the config). Pi clamps it to what the model supports. Within a run it only goes up: one step after 3 tool errors. If you set a thinking level yourself, auto mode keeps yours (shown as `(pinned)`) until `/auto on`.

## How routing picks (route mode and background agents)

1. **Classify the prompt** into `fast`, `default` or `strong` with cheap heuristics: words like *debug*, *design*, *refactor* or *review*, "why does/is it…" questions about behavior, prompt length, file paths mentioned, attached images, and whether the last run failed. Questions asking for judgement (*how*, *best*, *should*) are never `fast`. Short go-aheads ("yes", "go ahead") keep the previous tier; "and then add X" is classified as a new task. Skill and template prompts (`/skill:…`) are routed on their text.
2. **Drop legacy models** across the whole catalog, without a list: version numbers are parsed generically from ids (`x-opus-4-8` → family `x-opus-#`, version 4.8) and only the newest of each family is kept. Sizes (`8b`, `120b`, `a3b`) are not versions, and snapshots (`-20251001`, `@20241022`, `-05-06`, `-0709`, `-v1:0`) and routing prefixes (`vendor/`, `us.anthropic.`) collapse to their alias. Non-reasoning models are dropped when a reasoning model of the same provider is as large and no more expensive.
3. **Filter**: allowed providers, deny patterns, image support when needed, and a context window that holds the current conversation plus `reserveTokens`. This runs after step 2, so blocking the newest version never brings back an older one. Zero-priced models from a provider that also sells priced ones (free tiers, contributor programs) are skipped unless `includeFree` is on.
4. **Rank** within the current provider (keeps the prompt cache warm): reasoning, then price, then output limit, then window; on a full tie the GA release beats a preview and the alias beats a longer id. The tier maps to a percentile of that ranking, set by `budget`.
5. **Adjust** with learned outcomes (failed runs and tool error rate, at full weight after 10 runs; Esc aborts don't count) and favorites (`prefer`: +0.25 on the 0–1 ranking scale, which is ¾ of a step between neighbors in a 4-model pool and several steps in a large one; it wins close calls but not a clearly different tier). Untried models get a small exploration bonus.
6. **Hysteresis**: switching models drops the prompt cache, so it keeps the current model when it scores close, and won't downgrade while the context is above `cheapSwitchTokens` unless the cache is cold anyway (new session, just compacted). Upgrades always go through.

During a run it never switches models. After 3 tool errors it raises the thinking level one step, and the next prompt is routed as `strong`.

## Config

`~/.pi/agent/auto-mode.json`, all optional:

```json
{
  "mode": "latest",
  "subagents": true,
  "providers": ["openai-codex", "opencode-go"],
  "deny": ["*-preview*"],
  "prefer": ["opencode-go/*"],
  "budget": "balanced",
  "stickyProvider": true,
  "includeFree": false,
  "reserveTokens": 16384,
  "cheapSwitchTokens": 30000,
  "thinking": { "fast": "low", "default": "medium", "strong": "high" }
}
```

- `mode`: `latest`, `route` or `off`. The older `"enabled": true` still means `route`.
- `budget`: `frugal`, `balanced` or `max` shifts every tier down or up the ranking.
- `deny` (or `/auto deny add`) adds to the built-in deny list. Sonnet 5.5 is always blocked under any provider, alias or spelling (`sonnet-5-5`, `sonnet_5.5`, `Sonnet5.5`, display names); that can't be removed. Blocks always win over favorites. Patterns match `provider/id`, the bare id, or the display name, so `*luna*` blocks every luna version, current and future.
- `stickyProvider: false` ranks all providers together; prices across providers are less comparable.
- `includeFree: true` allows free-tier / contributor models (check their data terms first).
- A thinking level you set by hand is kept, even across model switches, until `/auto on` or a new session.
- If the config isn't valid JSON, auto mode uses defaults, warns, and refuses to save over it.

Learned outcomes are in `~/.pi/agent/auto-mode-stats.json`, merged on every write, so several open sessions don't overwrite each other.

## Limits

- Price stands in for capability. That works within a provider but is noisy across providers and for subscription models.
- The classifier is keyword-based. `/auto why` shows what it saw. Pick a model by hand to override it.
- Ids with no version number count as their own family, so they're never treated as legacy. A family renamed by a suffix (`x-4-pro` → `x-4.1-flash`) doesn't retire the old name.
- Another extension that switches to a model with a different id looks like a manual pick and pauses auto mode. (Re-selecting the same id, as codex-accounts does after an auth change, doesn't.)
