export const DIETS = ['jain', 'veg', 'eggetarian', 'nonveg'] as const;
export type Diet = (typeof DIETS)[number];

export const ALLERGENS = ['peanut', 'tree_nut', 'dairy', 'gluten', 'soy', 'egg', 'shellfish'] as const;
export type Allergen = (typeof ALLERGENS)[number];

export const CUISINES = [
  'Biryani', 'Chinese', 'Desserts', 'Healthy', 'North Indian', 'Seafood', 'South Indian', 'Street Food',
] as const;

export const ORDER_STATUSES = [
  'PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED',
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export type VegType = 'veg' | 'egg' | 'nonveg';

export interface Restaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  /** Screened text. The raw description never leaves the database. */
  description: string;
  description_flagged: boolean;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}

export interface Dish {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: VegType;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: number;
}

export interface Profile {
  user_id: string;
  name: string;
  diet: Diet;
  /** Allergens the catalogue labels, so they can be enforced from data. */
  allergens: Allergen[];
  /** Allergens the catalogue does not label (e.g. sesame). Matched on dish names only, with a warning. */
  untracked_allergens: string[];
  city: string;
  address: string;
  lat: number;
  lng: number;
  default_budget: number;
}

/** What a dish must satisfy. A request may tighten the profile, never loosen it. */
export interface Constraints {
  diet: Diet;
  allergens: Allergen[];
  untracked: string[];
}
