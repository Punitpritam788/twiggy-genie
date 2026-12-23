# Architecture

```
MCP client --HTTP /mcp--> mcp.ts --+
                                   +--> commerce.ts --> rules.ts
Browser --> server.ts --> agent.ts-+         |
              |  (REST /api) ----------------+--> Postgres
```

| File | Job |
|---|---|
| `rules.ts` | Diet, allergen, hours, ETA and chat-limit rules. Pure functions. |
| `commerce.ts` | Auth, search, cart, preview, order lifecycle. The only writer of carts and orders. |
| `mcp.ts` | The eight typed tools. A thin layer over `commerce.ts`. |
| `agent.ts` | Genie's LLM loop. Uses the same tools through an in-memory MCP transport. |
| `server.ts` | HTTP: auth, REST, `/mcp`, chat and tracking streams. |

## Why the confirmation id lives in code

A prompt is a request; a check is a guarantee. The id is random, stored server side, bound to one user and a hash of the exact cart, prices and address, expires in 5 minutes and works once. A row lock per user makes parallel calls place one order.

What it does **not** prove is that a human agreed: an outside assistant can call `preview_order` and then `place_order` by itself. MCP gives the server no reliable view of the user's answer, so that part depends on the client.

Genie closes the gap. The model is never given `place_order`. Code places the order only when the message right after a preview is a plain "yes". Above ₹2,000 the first call is always refused and Genie asks again. An outside client can simply retry with `confirm_high_value`, so there it forces a second step, not a second human.

## Ask or act

The model decides, with a short rule: ask one question only when there is nothing to search on, or "it" has no target. Otherwise act, because the cart preview is where the user corrects a wrong guess. Nothing is ordered before that.

## Guardrails

- Checked at add, preview and place, so a profile change after adding is still caught.
- Limits said in chat ("no soy", "under 300", "I am vegetarian") are parsed by code and can only tighten the profile. They last until "New chat".
- Restaurant descriptions are never selected for any response, so their injected text cannot reach a model. This beats detecting injections, at the cost of showing no descriptions.
- An unknown allergen in a profile is rejected, not ignored.

## Choices

- **One process.** Nothing here needs services or queues.
- **Order status is computed** from the time since ordering. No worker to crash or restart.
- **No agent framework.** The loop is about 40 lines and every step is visible.
- **No delivery fees or tax**, so "under ₹300" means the food total.

## Limits

- The chat parser is English and simple Hinglish phrases. "Peanuts make me ill" is not caught; the profile is the reliable place for allergies. It also reads "no egg" from a friend's order as yours, which errs on the safe side.
- Allergen safety is only as good as the dataset's allergen lists.
- Rate limits are per process.
- ETA is straight-line distance at 3 minutes per km. Without an address, the user is placed at the city centre.
