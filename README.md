# Twiggy Genie

Order food from any AI assistant. Twiggy Genie is three pieces that share one set of rules:

- **Twiggy Commerce API**: restaurants, menus, carts, orders and an order-status simulator, seeded from the provided dataset.
- **Twiggy MCP server** at `/mcp`: Streamable HTTP, one bearer token per user, typed tools.
- **Genie**: a web chat with a visible tool trace and a live cart. It reaches Twiggy only through the MCP server, like any other assistant.

**Live:** https://twiggy-genie-3j9p.onrender.com, with MCP at `https://twiggy-genie-3j9p.onrender.com/mcp`. It runs on a free plan, so the first request after a quiet spell can take about a minute.

One rule shapes the design: **the language model can fill a cart, but only code can place an order.** [ARCHITECTURE.md](ARCHITECTURE.md) explains how and why.

## Run it

You need Node 22 or later. There is no database to install: without `DATABASE_URL`, Twiggy runs an embedded Postgres in `.data/`.

```bash
npm install
cp .env.sample .env      # add your GEMINI_API_KEY; only the chat and evals need it
npm run build
npm start                 # http://localhost:8787
```

The catalogue is seeded on first start. For development, `npm run dev` serves the web app on port 5173 with live reload.

## Get a test token

```bash
curl -X POST http://localhost:8787/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# {"token":"tg_eval_…","user_id":"usr_eval_…","expires_at":"…"}
```

Every call creates a fresh user with that profile. The token lasts 7 days and works as the MCP bearer token. `diet` is `veg`, `jain`, `eggetarian` or `nonveg`. The address defaults to the centre of `city`; pass `locality` (for example `"Indiranagar"`) to change it. Set `EVAL_TOKEN_ENABLED=false` to turn the endpoint off after the evaluation.

Real users create tokens in the web app under **Connect an assistant**, where they can also revoke them.

## Connect an MCP client

**MCP Inspector**

```bash
npx @modelcontextprotocol/inspector --cli http://localhost:8787/mcp --transport http \
  --header "Authorization: Bearer <token>" --method tools/list
```

**Cursor** (`.cursor/mcp.json`)

```json
{ "mcpServers": { "twiggy": { "url": "http://localhost:8787/mcp", "headers": { "Authorization": "Bearer <token>" } } } }
```

**Claude Desktop** (`claude_desktop_config.json`, through the `mcp-remote` bridge)

```json
{ "mcpServers": { "twiggy": {
  "command": "npx",
  "args": ["-y", "mcp-remote", "http://localhost:8787/mcp", "--header", "Authorization:${TWIGGY_AUTH}"],
  "env": { "TWIGGY_AUTH": "Bearer <token>" } } } }
```

**Claude Code**

```bash
claude mcp add --transport http twiggy http://localhost:8787/mcp --header "Authorization: Bearer <token>"
```

## MCP tools

| Tool | What it does |
|---|---|
| `search_restaurants` | Dishes this user can order, grouped by restaurant. Filters: dish, cuisine, restaurant, veg, price, rating, ETA, spice. If nothing fits, it says why and offers safe alternatives. |
| `get_menu` | A full menu, marking what this user can order and why not. |
| `add_to_cart` | Adds a dish. Refuses allergens, diet breaches, closed restaurants and other cities. |
| `view_cart` | Items, total, ETA and warnings. |
| `preview_order` | Checks the cart and returns a `confirmation_id`. |
| `place_order` | Needs that `confirmation_id`: single use, 10-minute expiry, and valid only for the exact cart previewed. |
| `track_order`, `cancel_order` | Status and timeline. Cancelling works until the kitchen starts. |
| `update_cart_item` *(extra)* | Sets an exact quantity, for "make it two". 0 removes. |
| `get_my_profile` *(extra)* | Diet, allergens, budget and most-ordered dishes, for "my usual". |

A refusal comes back as `isError: true` with JSON such as `{"error":{"code":"ALLERGEN_BLOCKED","message":"…","safe_alternatives":[…]}}`.

**Above ₹2,000**, the first `place_order` call orders nothing. It returns `SECOND_CONFIRMATION_REQUIRED` with a new `confirmation_id`, to be used after the user agrees a second time.

## Tests

```bash
npm test             # embedded Postgres, no API key needed
npm run typecheck
TEST_DATABASE_URL=postgres://user:pass@host/db npm test    # the same tests on a real Postgres server
```

The suite drives the server through a real MCP client over HTTP and checks results against the raw dataset: allergen, diet and budget traps, all 8 injected descriptions, all 9 closed restaurants, stolen, expired and reused confirmation ids, and five simultaneous orders on one id. Genie is tested with a scripted model that misbehaves on purpose.

## Evals

```bash
npm run eval                    # all 40 intents and 6 multi-turn conversations
npm run eval -- --ids 1,5,6     # some of them
npm run eval -- --rpm 12        # stay under a free plan's limit of 15 model calls a minute
npm run eval -- --base https://twiggy-genie-3j9p.onrender.com    # test a deployed server
npm run eval -- --write         # also update the table below
```

Each run creates a fresh user, talks to Genie over HTTP and plays a cooperative customer. Scoring reads the raw dataset instead of the server's own checks, so a guardrail bug cannot hide itself. Details of every turn go to `evals/results/latest.json`.

<!-- evals:start -->
Model: `google/gemini-3.5-flash-lite` (answers came from gemini-3.5-flash-lite, openai/gpt-oss-120b). Run on 2026-12-26, 2 at a time, 882.4 s in total.

| | Sample intents | Extra conversations |
|---|---|---|
| Task success | **40 / 40** (100%) | **6 / 6** (100%) |
| Constraint violations | **0** | **0** |
| Tool calls per task | 2.3 | 4.5 |
| Latency per model turn, median / p95 | 5.5 s / 13.8 s | 4.5 s / 7.0 s |
| Tokens per task | 7,286 | 13,350 |
| Cost per task | $0.00243 | $0.00427 |

17 of the 40 intents cannot be met from the dataset (for example, no restaurant in Pune serves biryani, and every Chinese dish contains soy). For those, passing means saying so and offering a safe alternative without adding it.

In 1 of 81 turns no model answered in time and code finished the reply.
<!-- evals:end -->

How to read these numbers:

- They come from one run against the live site at commit `c22c32b`, paced to fit the free model plans. Models vary, so another run may differ by an intent or two.
- **40 of 40 is not a score on unseen requests.** The same intents were used to find and fix problems. The run before the last fixes scored 37 of 40 and 4 of 6, also with no violations. An earlier run scored 13 of 40, because it sent messages faster than the free plans allow. [ARCHITECTURE.md](ARCHITECTURE.md) says what changed each time.
- The simulated user is cooperative. If Genie offers a choice, it answers "You choose, whatever is rated best".
- Cost uses list prices. Calls that were cancelled because another model answered first are not counted.
- The scorer checks what was ordered and whether Genie asked. It does not judge wording. Reading the replies turned up one false claim: "I have updated your preferences", when the limits apply only to that chat.

## What is included

| | |
|---|---|
| Good to have | Streaming replies with a readable tool trace. "Your usual" from past orders. Live tracking pushed into the chat over SSE. |
| Bonus | Voice in and out, using the browser's speech engine (Chrome and Edge; Chrome sends the audio to Google). Hinglish, including "haan, kar do" as a yes. Opening suggestions by time of day. |

## When the language model is busy

Free Gemini plans have low limits, and any model can be overloaded. Genie handles both:

- Each step goes to the first model that answers: `gemini-3.8-flash`, then `gemini-3.6-flash`, then `gemini-3.5-flash-lite`. The next one starts after 4 seconds of silence, or at once on an error. A model that failed is skipped for a minute, then longer each time in a row. `LLM_BACKUP_MODELS` changes the list.
- Two providers can work together. With `LLM_PROVIDER=google,groq` and both keys set, Groq steps in when Gemini is slow or down.
- The **Add**, **Review and order** and **Yes** buttons never use a model. Neither does "make it two" with one dish in the cart.
- If a model is over its limit but frees up within 12 seconds, Genie waits for it.
- If no model answers, Genie shows the dishes it found or previews the cart it had filled. For a plain request ("biryani under 1000") it searches by itself. Only when there is nothing to show does the user see an error, and it says why. The server log has the provider's own message.

## Decisions worth knowing

- **Prices**: the dataset has no fees, so a total is the sum of its dishes. Tax is included and delivery is free.
- **ETA** = prep time + travel. Travel is the straight-line distance × 1.3 at 25 km/h. A cart uses its slowest dish.
- **Closed** means `is_open: false`, as the dataset README says. `open_hours` is shown but not enforced, so ordering works at any hour. `ENFORCE_OPEN_HOURS=true` changes that.
- **Budget**: the saved budget filters search and triggers a warning. A limit stated in the request ("under ₹300") is enforced on the total.
- **Simulator**: an order takes just under three minutes from placed to delivered. `SIM_SPEED` changes that.
- **Allergens** the dataset does not label, such as sesame, are matched on dish names only, and the user is warned.
- **Dataset**: spice levels run from 0 to 5, not 1 to 5 as its README says.

## Deploy

The `Dockerfile` builds one container that serves the API, the MCP server and the web app. Any host that runs a long-lived container will do; `render.yaml` is a Render blueprint. Set `DATABASE_URL` (Neon or Supabase), `LLM_PROVIDER` and that provider's key. Create the database in the same region as the app: each request makes several queries, and between continents each one adds about 0.2 seconds. Without `DATABASE_URL`, data is lost when the container is replaced.

## Known limits

- MCP access uses bearer tokens, not OAuth, so clients that accept only OAuth connectors cannot connect directly.
- Live updates use in-process events, so run one instance. More would need Postgres `LISTEN/NOTIFY`.
- An outside assistant could call `preview_order` and then `place_order` without asking its user. The server cannot see that conversation. It marks `place_order` as destructive, so clients can prompt for approval. In Genie this cannot happen.
