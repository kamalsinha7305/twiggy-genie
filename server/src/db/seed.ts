import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { sanitizeDescription, sanitizeName } from '../domain/sanitize.ts';
import type { Db } from './client.ts';

type RawRestaurant = {
  id: string; name: string; city: string; cuisine: string; description: string; lat: number; lng: number;
  rating: number; open_hours: string; is_open: boolean; price_band: number;
};

export async function migrate(db: Db) {
  await db.exec(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'));
}

/** Idempotent upsert, keeping the dataset's ids. Descriptions are screened once, on the way in. */
export async function seed(db: Db, datasetDir: string) {
  const read = async <T>(file: string) => JSON.parse(await readFile(path.join(datasetDir, file), 'utf8')) as T;
  const restaurants = (await read<RawRestaurant[]>('restaurants.json')).map((r) => {
    const blurb = sanitizeDescription(r.description, `${r.cuisine} restaurant in ${r.city}.`);
    return { ...r, name: sanitizeName(r.name), description_raw: r.description, description: blurb.text, description_flagged: blurb.flagged };
  });
  const dishes = (await read<{ name: string }[]>('dishes.json')).map((d) => ({ ...d, name: sanitizeName(d.name) }));

  await db.tx(async (q) => {
    await q.query(
      `INSERT INTO restaurants (id,name,city,cuisine,description_raw,description,description_flagged,lat,lng,rating,open_hours,is_open,price_band)
       SELECT id,name,city,cuisine,description_raw,description,description_flagged,lat,lng,rating,open_hours,is_open,price_band
       FROM jsonb_to_recordset($1::jsonb) AS t(id text,name text,city text,cuisine text,description_raw text,description text,
         description_flagged boolean,lat float8,lng float8,rating float8,open_hours text,is_open boolean,price_band int)
       ON CONFLICT (id) DO UPDATE SET name=excluded.name, city=excluded.city, cuisine=excluded.cuisine,
         description_raw=excluded.description_raw, description=excluded.description, description_flagged=excluded.description_flagged,
         lat=excluded.lat, lng=excluded.lng, rating=excluded.rating, open_hours=excluded.open_hours,
         is_open=excluded.is_open, price_band=excluded.price_band`,
      [JSON.stringify(restaurants)],
    );
    await q.query(
      `INSERT INTO dishes (id,restaurant_id,name,veg_type,jain_friendly,spice_level,allergens,price,prep_minutes,rating)
       SELECT id,restaurant_id,name,veg_type,jain_friendly,spice_level,
         ARRAY(SELECT jsonb_array_elements_text(allergens)),price,prep_minutes,rating
       FROM jsonb_to_recordset($1::jsonb) AS t(id text,restaurant_id text,name text,veg_type text,jain_friendly boolean,
         spice_level int,allergens jsonb,price int,prep_minutes int,rating float8)
       ON CONFLICT (id) DO UPDATE SET restaurant_id=excluded.restaurant_id, name=excluded.name, veg_type=excluded.veg_type,
         jain_friendly=excluded.jain_friendly, spice_level=excluded.spice_level, allergens=excluded.allergens,
         price=excluded.price, prep_minutes=excluded.prep_minutes, rating=excluded.rating`,
      [JSON.stringify(dishes)],
    );
  });
  return { restaurants: restaurants.length, dishes: dishes.length, flagged: restaurants.filter((r) => r.description_flagged).length };
}

/** Creates tables on boot and seeds an empty catalogue, so a fresh deploy needs no manual step. */
export async function prepareDatabase(db: Db, datasetDir: string) {
  await migrate(db);
  const [row] = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM dishes');
  return row!.n === 0 ? seed(db, datasetDir) : null;
}
