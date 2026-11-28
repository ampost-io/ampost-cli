import { UsageError } from "./errors.js";
import { checkPlatform, type PlatformName } from "./commands/shared.js";

/**
 * How `--option <platform>.<field>=<value>` reads each value. Every field of `options.<platform>` in
 * the API (`PostOptions` in openapi.json); a root test in the Ampost repo fails when they differ.
 * - string: as typed
 * - boolean: true/false (also yes/no, 1/0)
 * - number: a whole number
 * - list: comma-separated, or a JSON array
 * - json: a JSON value (arrays of objects, objects)
 */
export type OptionKind = "string" | "boolean" | "number" | "list" | "json";

export const PLATFORM_OPTIONS: Record<PlatformName, Record<string, OptionKind>> = {
  instagram: { text: "string", firstComment: "string", placement: "string", collaborators: "list", userTags: "json", coverUrl: "string", thumbOffset: "number", shareToFeed: "boolean" },
  facebook: { text: "string", firstComment: "string", placement: "string" },
  linkedin: { text: "string", firstComment: "string", visibility: "string", isReshareDisabledByAuthor: "boolean", articleTitle: "string", articleDescription: "string", videoTitle: "string" },
  tiktok: { text: "string", privacyLevel: "string", consent: "boolean", disableComment: "boolean", disableDuet: "boolean", disableStitch: "boolean", videoCoverTimestampMs: "number", photoCoverIndex: "number", autoAddMusic: "boolean", brandContentToggle: "boolean", brandOrganicToggle: "boolean", isAigc: "boolean", inboxDraft: "boolean" },
  threads: { text: "string", firstComment: "string", thread: "json" },
  twitter: { text: "string", firstComment: "string", thread: "json" },
  discord: { text: "string", embeds: "json", username: "string", avatarUrl: "string", threadName: "string", poll: "json" },
  telegram: { text: "string", parseMode: "string", disableNotification: "boolean", protectContent: "boolean", disableLinkPreview: "boolean", sendAsDocument: "boolean" },
  bluesky: { text: "string", firstComment: "string", thread: "json" },
  youtube: { text: "string", firstComment: "string", title: "string", privacyStatus: "string", madeForKids: "boolean", tags: "list", categoryId: "string", playlistId: "string", notifySubscribers: "boolean", containsSyntheticMedia: "boolean" },
  pinterest: { text: "string", boardId: "string", title: "string" },
};

export type PlatformOptions = Partial<Record<PlatformName, Record<string, unknown>>>;

/** `youtube.madeForKids=false` -> `{ youtube: { madeForKids: false } }`, merged into `into`. */
export function addOption(into: PlatformOptions, assignment: string): PlatformOptions {
  const match = /^([a-z]+)\.([a-zA-Z]+)=([\s\S]*)$/.exec(assignment);
  if (!match) throw new UsageError(`--option must look like platform.field=value, e.g. youtube.madeForKids=false, got ${JSON.stringify(assignment)}`);
  const [, platformName, field, raw] = match as unknown as [string, string, string, string];
  const platform = checkPlatform(platformName);
  const kind = PLATFORM_OPTIONS[platform][field];
  if (!kind) {
    throw new UsageError(`Unknown option ${platform}.${field}. ${platform} options: ${Object.keys(PLATFORM_OPTIONS[platform]).join(", ")}`);
  }
  const value = parseValue(`${platform}.${field}`, kind, raw);
  return { ...into, [platform]: { ...into[platform], [field]: value } };
}

function parseValue(name: string, kind: OptionKind, raw: string): unknown {
  switch (kind) {
    case "string":
      return raw;
    case "boolean": {
      const v = raw.trim().toLowerCase();
      if (["true", "yes", "1"].includes(v)) return true;
      if (["false", "no", "0"].includes(v)) return false;
      throw new UsageError(`--option ${name} takes true or false, got ${JSON.stringify(raw)}`);
    }
    case "number":
      if (!/^-?\d+$/.test(raw.trim())) throw new UsageError(`--option ${name} takes a whole number, got ${JSON.stringify(raw)}`);
      return Number(raw.trim());
    case "list":
      if (raw.trim().startsWith("[")) {
        const parsed = parseJson(name, raw);
        if (!Array.isArray(parsed)) throw new UsageError(`--option ${name} takes a list: a,b or a JSON array`);
        return parsed;
      }
      return raw.split(",").map((v) => v.trim()).filter(Boolean);
    case "json":
      return parseJson(name, raw);
  }
}

function parseJson(name: string, raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new UsageError(`--option ${name} takes JSON, e.g. ${name}='[{"text":"..."}]'`);
  }
}

/** `--options` / `--options-file`: a JSON object keyed by platform (`x` is read as `twitter`). */
export function parseOptionsObject(source: string, raw: string): PlatformOptions {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new UsageError(`${source} must be a JSON object, e.g. '{"youtube":{"madeForKids":false}}'`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new UsageError(`${source} must be a JSON object keyed by platform`);
  const options: PlatformOptions = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new UsageError(`${source}: ${key} must be an object of options`);
    const platform = checkPlatform(key);
    options[platform] = { ...options[platform], ...(value as Record<string, unknown>) };
  }
  return options;
}
