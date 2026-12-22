export const fileUrl = (sound, file) => `/sounds/${sound.id}/${file}?v=${sound.files[file]?.v ?? 0}`;
/** Factor for the measured and the chosen gain together. */
export const gainOf = (sound, file) => 10 ** (((sound.files[file]?.gain ?? 0) + sound.adjust) / 20);
