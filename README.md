# Twiggy Genie

[![Tests](https://github.com/Punitpritam788/twiggy-genie/actions/workflows/test.yml/badge.svg)](https://github.com/Punitpritam788/twiggy-genie/actions/workflows/test.yml)
[![Live demo](https://img.shields.io/badge/live-demo-b8420c)](https://twiggy-genie-63qo.onrender.com)
[![MCP](https://img.shields.io/badge/MCP-Streamable%20HTTP-15232b)](https://twiggy-genie-63qo.onrender.com/try.html)
[![Eval](https://img.shields.io/badge/eval-39%2F40%20passed-1b6644)](EVALS.md)
![Node](https://img.shields.io/badge/node-22.18%2B-417e38)

Order food from any MCP-capable assistant, or from Twiggy's own chat. One Node app holds the Commerce API, the MCP server and the Genie web agent.

Live: https://twiggy-genie-63qo.onrender.com (MCP endpoint `https://twiggy-genie-63qo.onrender.com/mcp`, try the tools at [https://twiggy-genie-63qo.onrender.com/try.html](https://twiggy-genie-63qo.onrender.com/try.html)). The free host sleeps when idle, so the first visit can take a minute.

## Demo

The MCP test page running a whole order, then refusing a dish with peanuts. It calls the real tools, recorded on a local copy with the clock set to lunch time. [Try it yourself](https://twiggy-genie-63qo.onrender.com/try.html).

![Finding food, adding it to the cart, checking the bill, placing the order, and a peanut dish being refused](docs/demo.gif)

## Screenshots

Sign-in:

![Sign-in screen with a three step explanation: ask, check, say yes](docs/signin.png)

Chat. The replies in this picture come from a stand-in model used for testing; the cart, bill and order are real app behaviour.

![Chat screen with an order preview, the cart and the order status](docs/screenshot.png)

## Run it

Needs Node 22.18 or newer, Postgres and an API key for any OpenAI-compatible LLM with tool calling.

```bash
npm ci
docker compose up -d db      # or use your own Postgres
cp .env.example .env         # set LLM_API_KEY
npm start                    # http://localhost:3000, seeds the database on first start
```

## Get a test token

```bash
curl -X POST http://localhost:3000/api/eval/token -H 'Content-Type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

`diet`: `veg`, `jain`, `eggetarian`, `nonveg`. `allergens`: `dairy`, `gluten`, `soy`, `peanut`, `tree_nut`, `egg`, `shellfish`. In the web app, "Copy MCP token" gives your own account's token. Tokens last 30 days.

## Connect an MCP client

Endpoint: `<base URL>/mcp` (Streamable HTTP), header `Authorization: Bearer <token>`.

MCP Inspector: `npx @modelcontextprotocol/inspector`, choose Streamable HTTP, enter the URL and header.

Cursor (`mcp.json`):

```json
{ "mcpServers": { "twiggy": { "url": "http://localhost:3000/mcp", "headers": { "Authorization": "Bearer TOKEN" } } } }
```

Claude Desktop, through the `mcp-remote` bridge (`claude_desktop_config.json`):

```json
{ "mcpServers": { "twiggy": { "command": "npx",
  "args": ["mcp-remote", "http://localhost:3000/mcp", "--header", "Authorization:${AUTH}"],
  "env": { "AUTH": "Bearer TOKEN" } } } }
```

Tools: `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`.

Restaurants open by their hours in IST. Most are closed between 23:00 and 10:00. For testing at night, start the server with `FAKE_NOW=2026-12-23T13:00:00+05:30`.

## Try it in the browser

`/try.html` is an MCP console: get a trial token, pick a tool and run it against `/mcp`. No LLM key is needed. In the Genie chat, visitors can enter their own API key. It is sent with their messages, used for that request and not stored by the server.

## Test and evaluate

```bash
docker compose exec db createdb -U postgres twiggy_test   # once
npm test                           # no LLM key needed; wipes twiggy_test
npm run eval                       # 40 intents on a real LLM, writes EVALS.md
```

How the eval scores an intent:

- **Order intents:** a preview was shown, nothing was ordered before "yes", and "yes" placed the order (two above ₹2,000).
- **Clarify intents:** the reply asks a question and nothing was added to the cart.
- **No safe match** (checked against the raw data), **or a named restaurant that is not in the user's city:** the reply says so. This is a keyword check, so read the failures and a few passes by hand.
- **Violations:** allergen, diet and total are checked against the raw dataset, not by the app's own rules.

## Results

All 40 sample intents on `gemini-3.5-flash-lite`, 24 December 2026:

| Task success | Constraint violations | Avg tool calls | Avg latency | Avg tokens in / out | Cost |
|---|---|---|---|---|---|
| 39/40 | 0 | 3.0 | 8.3 s | 18,191 / 204 | $0 (free tier) |

The first run scored 36/40. [EVALS.md](EVALS.md) says what changed, including the scorer fixes, and describes the remaining failure.

## Extras

Streaming replies with a tool trace, live order tracking (SSE), past orders in Genie's context, voice input and output (Chrome or Edge), Hinglish.

## Privacy and terms

See `public/legal.html` (the same text is in `docs/`). Sign-up needs consent, and users can delete their account. If you run your own copy, change the operator and contact details.

## Deploy

On Render: New, Blueprint, pick this repository, and paste your `LLM_API_KEY` when asked. `render.yaml` creates the app and the database. The free app sleeps when idle, so the first visit is slow, and Render's free database expires after 30 days.

Any other host that runs the `Dockerfile` works too: set `DATABASE_URL` and `LLM_API_KEY`.
