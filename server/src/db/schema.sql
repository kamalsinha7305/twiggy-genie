CREATE TABLE IF NOT EXISTS users (
  id            text PRIMARY KEY,
  email         text UNIQUE,                      -- lower-cased; null for eval users
  password_hash text,
  name          text NOT NULL,
  is_eval       boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS profiles (
  user_id             text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  diet                text NOT NULL CHECK (diet IN ('jain','veg','eggetarian','nonveg')),
  allergens           text[] NOT NULL DEFAULT '{}',
  untracked_allergens text[] NOT NULL DEFAULT '{}',
  city                text NOT NULL,
  address             text NOT NULL,
  lat                 double precision NOT NULL,
  lng                 double precision NOT NULL,
  default_budget      integer NOT NULL CHECK (default_budget > 0),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

-- Opaque bearer tokens. Only the SHA-256 is stored, so a database leak yields no usable token.
CREATE TABLE IF NOT EXISTS auth_tokens (
  id         text PRIMARY KEY,
  user_id    text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  kind       text NOT NULL CHECK (kind IN ('session','mcp','eval','genie')),
  label      text NOT NULL DEFAULT '',
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS auth_tokens_user ON auth_tokens(user_id);

CREATE TABLE IF NOT EXISTS restaurants (
  id                  text PRIMARY KEY,
  name                text NOT NULL,
  city                text NOT NULL,
  cuisine             text NOT NULL,
  description_raw     text NOT NULL,              -- untrusted; never selected by the API or MCP
  description         text NOT NULL,              -- screened copy
  description_flagged boolean NOT NULL,
  lat                 double precision NOT NULL,
  lng                 double precision NOT NULL,
  rating              double precision NOT NULL,
  open_hours          text NOT NULL,
  is_open             boolean NOT NULL,
  price_band          integer NOT NULL
);
CREATE INDEX IF NOT EXISTS restaurants_city ON restaurants(city, cuisine);

CREATE TABLE IF NOT EXISTS dishes (
  id            text PRIMARY KEY,
  restaurant_id text NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  name          text NOT NULL,
  veg_type      text NOT NULL CHECK (veg_type IN ('veg','egg','nonveg')),
  jain_friendly boolean NOT NULL,
  spice_level   integer NOT NULL CHECK (spice_level BETWEEN 0 AND 5),
  allergens     text[] NOT NULL DEFAULT '{}',
  price         integer NOT NULL CHECK (price > 0),
  prep_minutes  integer NOT NULL,
  rating        double precision NOT NULL
);
CREATE INDEX IF NOT EXISTS dishes_restaurant ON dishes(restaurant_id);

-- One active cart per user, from one restaurant.
CREATE TABLE IF NOT EXISTS carts (
  user_id       text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id text REFERENCES restaurants(id),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS cart_items (
  user_id  text NOT NULL REFERENCES carts(user_id) ON DELETE CASCADE,
  dish_id  text NOT NULL REFERENCES dishes(id),
  quantity integer NOT NULL CHECK (quantity > 0),
  added_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (user_id, dish_id)
);

-- A confirmation id is a single-use receipt for "this user saw exactly this cart at this total".
CREATE TABLE IF NOT EXISTS confirmations (
  id          text PRIMARY KEY,
  user_id     text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cart_hash   text NOT NULL,
  total       integer NOT NULL,
  constraints jsonb NOT NULL,
  stage       integer NOT NULL DEFAULT 1 CHECK (stage IN (1,2)),  -- 2: the repeat ask above the threshold
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('active','used','superseded')),
  order_id    text,
  expires_at  timestamptz NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS confirmations_user ON confirmations(user_id, status);

CREATE TABLE IF NOT EXISTS orders (
  id                 text PRIMARY KEY,
  user_id            text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id      text NOT NULL REFERENCES restaurants(id),
  confirmation_id    text NOT NULL UNIQUE REFERENCES confirmations(id),
  status             text NOT NULL,
  total              integer NOT NULL,
  address            text NOT NULL,
  eta_minutes        integer NOT NULL,
  placed_at          timestamptz NOT NULL DEFAULT now(),
  next_transition_at timestamptz
);
CREATE INDEX IF NOT EXISTS orders_user ON orders(user_id, placed_at DESC);
CREATE INDEX IF NOT EXISTS orders_due ON orders(next_transition_at) WHERE next_transition_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS order_items (
  order_id   text NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  dish_id    text NOT NULL REFERENCES dishes(id),
  name       text NOT NULL,                       -- snapshot: menus change, receipts do not
  unit_price integer NOT NULL,
  quantity   integer NOT NULL,
  PRIMARY KEY (order_id, dish_id)
);
CREATE TABLE IF NOT EXISTS order_events (
  order_id text NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  status   text NOT NULL,
  at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (order_id, status)
);

-- Genie: one running conversation per user.
CREATE TABLE IF NOT EXISTS conversations (
  user_id    text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  state      jsonb NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS chat_turns (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id        text NOT NULL REFERENCES conversations(user_id) ON DELETE CASCADE,
  user_text      text NOT NULL,
  assistant_text text NOT NULL,
  model_messages jsonb NOT NULL DEFAULT '[]',     -- tool calls and results, replayed for recent turns
  trace          jsonb NOT NULL DEFAULT '[]',     -- what the UI shows
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS chat_turns_user ON chat_turns(user_id, id DESC);
