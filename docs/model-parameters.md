# Playground model parameters

Checked against official API documentation on 2026-10-01:

- [OpenAI model guide](https://developers.openai.com/api/docs/guides/latest-model), [reasoning guide](https://developers.openai.com/api/docs/guides/reasoning)
- [Kimi K3](https://platform.kimi.ai/docs/guide/kimi-k3-quickstart)
- [Claude effort](https://platform.claude.com/docs/en/build-with-claude/effort)
- [Gemini thinking](https://ai.google.dev/gemini-api/docs/generate-content/thinking)

The curated contract lives in `okapi-providers::model_parameters`. It matches exact
**upstream** IDs after channel mapping, not catalog capability checkboxes. `k3` is
recognized only for the official Kimi Coding Plan endpoint. OpenAI's dated snapshots
(`<alias>-YYYY-MM-DD`) share their alias's contract.

Added 2026-12-11 from the providers' model pages:

- `claude-haiku-5-5`: all five effort levels, default `medium` (effort page: "Opus 5.5 and
  Haiku 5.5 default to medium"); "Omit `temperature`, `top_p`, and `top_k`."
- `gpt-6.1-terra`: "`reasoning.effort` supports `none`, `low`, `medium` (default), `high`,
  `xhigh`, and `max`." Sampling only with an explicit `none`, as for GPT-6 Sol / Luna.
- `gpt-6.3-astra`: "choose `low`, `medium`, `high`, `xhigh`, or `max`"; no default stated.
  Codex CLI 0.177.1 sends Persistent mode as `reasoning.effort: "disabled"` plus the clock
  tool (local capture, 2026-12-12): the gateway forwards that value; the playground does not
  offer it.
- `gpt-6.2-astra`, `gpt-6.2-sol`: the pages state only "The API rejects requests that set
  reasoning effort to `none`", and the migration guide says to move `none` / `minimal` to
  `low` and to omit `temperature`, `top_p`, `logprobs`. The rest of the list follows the GPT-6
  Astra / Sol line (`low` … `max`); no default stated. A level this over-admits is judged by
  the upstream, not refused here.
- Gemini 4 (thinking page table): `gemini-4-carbon` and `gemini-4-argon` take `low`,
  `medium`, `high`, default `medium`; `gemini-4-neon` and `gemini-4-hydrogen` add `xhigh`,
  default `high`. `minimal` is rejected and thinking cannot be turned off on all four.
  Argon routes to Carbon from 2026-12-15.

Added 2026-12-21 from Anthropic's model pages and pricing table:

- `claude-opus-5-6`, `claude-sonnet-5-6`: adaptive thinking always on, all five effort levels
  (`low`, `medium`, `high`, `xhigh`, `max`), default `medium` (Sonnet 5.6 changed default from
  5.5's `high` to `medium`); omit sampling parameters (`temperature`, `top_p`, `top_k`).

**Family fallback.** An ID outside the table that belongs to a family whose request shape
is documented family-wide borrows only that shape and stays `known: false`. The relay does
not refuse an effort level on the upstream's behalf, and the playground still says the rules
are not preset. `efforts` lists the levels every documented member accepts, as choices only.

- OpenAI `gpt-<N>` with N ≥ 5, and the `o<digit>` series: reasoning models, so a Chat
  `max_tokens` becomes `max_completion_tokens`. Sampling is left to the upstream.
- Claude 5 and later, every line (`claude-<line>-<major>[-<minor>]`): adaptive thinking plus
  `output_config.effort`. Extended thinking with `budget_tokens` is "not accepted on later
  models", so the legacy budget translation must not reach them. 4.x stays exact-only.
- Gemini 4 (`gemini-4-…`): `thinkingLevel` is required. A known variant with a release
  suffix takes that variant's levels; a new variant gets `low` / `medium` / `high` and no
  default. Live, TTS, image, audio and embedding models are excluded.

Any other custom ID remains passthrough; it does not inherit effort choices from a guessed
vendor.

`GET /api/me/playground/parameters?model=...` authenticates the session and optional
`X-Okapi-Playground-Key`, verifies ownership, model allowlist and published pricing,
then reads the same canonical model/pool chain as the gateway. It returns only
the common safe controls across available chat candidates, including fallback
pools and channel strip/inject settings. It does not spend quota or call upstream.
The chat relay checks these rules again before billing; browser-side validation
is not an authorization boundary.

Blank fields are omitted. GPT reasoning sampling is conditional on effective
effort `none`; Kimi K3 fixed sampling fields are not editable. Effort uses the
actual API dialect: Chat `reasoning_effort`, Responses `reasoning.effort`, Claude
`output_config.effort`, Gemini 3 `thinkingLevel`. Claude budget-based models and
Gemini 2.5 instead offer an optional positive thinking-token budget. Budget is
not equivalent to effort; defaults remain with the model. The output cap includes
reasoning and is never enlarged by the modern effort translator.

A native Messages request that already carries `output_config.effort` (Claude Code
always does) keeps it exactly as written: it is neither replaced by the level folded
from its `thinking` object nor judged against this table, because the table can lag
the upstream and the upstream rejects what it does not accept. The unified spellings
(`reasoning_effort`, `reasoning.effort`) still take precedence and are still validated.

Model/key changes reset model-specific parameters; old local settings and presets
remain readable but incompatible fields cannot be sent. Kimi K3 follow-up turns
include the assistant's `reasoning_content` for the same requested model. Signed
Claude thinking blocks and Gemini thought signatures are not reconstructed from
text: their native multi-turn protocols are outside this text playground's scope.

The playground loads every model and group page using the authenticated catalog
loader. Marketplace server pagination remains unchanged. If parameter metadata
is unavailable on an old backend, the UI omits sampling and effort rather than
guessing support.
