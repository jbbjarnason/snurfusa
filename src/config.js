// Everything a household might want to change lives here.

// Bucket days/weeks in this zone. Weeks start on Monday.
export const TIME_ZONE = "Atlantic/Reykjavik";

// The two people (ids 1 and 2, default names "Jón" and "Maki") are created by
// migrations/0001_init.sql; names are changed in the app (PUT /api/people/:id).

// Bonus chores: one tap adds a fixed entry. Add more here; ids are stored on
// entries, so never reuse an id for a different chore.
export const CHORES = [
  { id: "uppthvottur-ut", name: "Taka úr uppþvottavél", minutes: 5 },
  { id: "uppthvottur-inn", name: "Kveikja á uppþvottavél", minutes: 5 },
  { id: "ryksuga", name: "Kveikja á ryksuguróbót", minutes: 5 },
  { id: "thvottavel-inn", name: "Setja í þvottavél", minutes: 5 },
  { id: "thurrkari-inn", name: "Setja í þurrkara", minutes: 5 },
  { id: "thurrkari-ut", name: "Taka úr þurrkara", minutes: 5 },
];

export const STATS_DAYS = 14;
export const STATS_WEEKS = 12;
