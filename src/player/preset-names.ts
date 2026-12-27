// The CLI validates names before loading any installer or ZIP reader.
export const isImportedPack = (value: unknown): value is `import:${string}` => typeof value === "string" && /^import:[a-f0-9-]{36}$/.test(value);
export const PRESET_PACKS = ["classic", "cream-of-the-crop", "combined", "milkdrop-original", "en-d"] as const;
export type PresetPack = typeof PRESET_PACKS[number] | `import:${string}`;
export const isPresetPack = (value: unknown): value is PresetPack => PRESET_PACKS.includes(value as typeof PRESET_PACKS[number]) || isImportedPack(value);
export type DownloadablePack = Exclude<typeof PRESET_PACKS[number], "classic" | "combined">;
export const DOWNLOADABLE_PACKS: DownloadablePack[] = ["cream-of-the-crop", "milkdrop-original", "en-d"];
