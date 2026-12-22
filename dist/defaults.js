/** Built-in effects that start out as favourites. */
export const PINS = [
    "sword-clash", "arrow", "fireball", "lightning", "monster-roar",
    "door-creak", "footsteps", "thunder", "suspense", "dice",
];
const mix = { music: 0.7, ambience: 0.7 };
export const SCENES = [
    { id: "tavern", name: "Tavern", musicId: "tavern-tune", playlist: null, ambience: { campfire: 0.6, crowd: 0.8 }, scatter: {}, mix, fade: 3 },
    { id: "on-the-road", name: "On the road", musicId: "quiet-road", playlist: null, ambience: { wind: 0.5, forest: 0.7 }, scatter: {}, mix, fade: 4 },
    { id: "dungeon", name: "Dungeon", musicId: "old-ruins", playlist: null, ambience: { cave: 0.8, dungeon: 0.7 }, scatter: { "door-creak": { every: 120, volume: 0.35 } }, mix, fade: 4 },
    { id: "storm", name: "Stormy night", musicId: null, playlist: null, ambience: { rain: 0.9, wind: 0.7 }, scatter: { thunder: { every: 30, volume: 0.7 }, "wolf-howl": { every: 120, volume: 0.35 } }, mix, fade: 4 },
    { id: "fight", name: "Fight", musicId: "battle-drums", playlist: null, ambience: {}, scatter: {}, mix: { music: 0.8, ambience: 0.7 }, fade: 1 },
    { id: "boss-fight", name: "Boss fight", musicId: "boss-approaches", playlist: null, ambience: { wind: 0.6 }, scatter: { thunder: { every: 60, volume: 0.6 } }, mix: { music: 0.85, ambience: 0.6 }, fade: 1 },
    { id: "camp", name: "Long rest", musicId: "long-rest", playlist: null, ambience: { campfire: 0.8, night: 0.6 }, scatter: { "wolf-howl": { every: 120, volume: 0.25 } }, mix, fade: 5 },
];
export const DECK = {
    pages: [
        {
            name: "Scenes",
            keys: [
                { type: "scene", id: "tavern" }, { type: "scene", id: "on-the-road" }, { type: "scene", id: "dungeon" }, { type: "scene", id: "storm" },
                { type: "scene", id: "boss-fight" }, { type: "scene", id: "camp" }, { type: "quiet" }, { type: "fade" },
            ],
        },
        {
            name: "Effects",
            keys: PINS.slice(0, 8).map((id) => ({ type: "effect", id })),
        },
    ],
};
