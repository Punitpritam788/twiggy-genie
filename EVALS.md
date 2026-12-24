# Eval results
Model `gemini-3.5-flash-lite`, 2026-12-24, clock fixed at 2026-12-23T13:00:00+05:30.
| Metric | Value |
|---|---|
| Intents completed | 40 (0 errored and are not counted below) |
| Task success | 39/40 (98%) |
| Constraint violations | 0 |
| Average tool calls | 3.0 |
| Average latency | 8.3 s |
| Average tokens (in / out) | 18191 / 204 |
| Average cost | $0.00000 (prices not set) |
- #6 "order from Spice House 7, whatever they recommend": did not say it is unavailable
  - Reply: Spice House 7 wasn't found. Here are some other restaurants open near you:

## History and reading of these numbers

| Run (24 Dec 2026, all 40 intents) | Success | Violations |
|---|---|---|
| [First](https://github.com/Punitpritam788/twiggy-genie/actions/runs/51540456146) | 36/40 | 0 |
| [After fixes](https://github.com/Punitpritam788/twiggy-genie/actions/runs/51543285080) | 39/40 | 0 |

Of the first run's four failures:

- **Genie's fault (#4):** "something nice" picked a dish without asking. Fixed with a clearer prompt rule.
- **The scorer's fault (#15, #29, #24):** there is no chicken biryani in those cities, and a correct soy refusal used "don't". The scorer now checks the raw data and accepts that wording, so part of the gain from 36 to 39 comes from the scorer, not from Genie.

The remaining failure, #6: the reply said the restaurant "wasn't found" (wording the keyword check misses) but then listed no alternatives. The scorer was left as it is.

This is one run per version. The model is not deterministic, so numbers can differ between runs. Success is judged by automated checks, not by reading every reply. Latency includes waiting caused by free-tier rate limits. The cost was $0 on the free tier; multiply the token counts by a paid price to estimate it.
