import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { Context, Effect, Layer, Option, Predicate, Ref, Result, Schema } from "effect";

import { SettingsReadError, SettingsWriteError } from "./errors.js";
import { THINKING_LEVELS, type ThinkingLevel } from "./thinking.js";

/** Both choice fields use this to mean "whatever the parent session is on". */
export const INHERIT = "inherit";

/** A concrete model id, or INHERIT to follow the parent. */
export type ModelChoice = string;

/** A concrete level, or INHERIT to leave the per-task field in charge. */
export type ThinkingChoice = typeof INHERIT | ThinkingLevel;

/**
 * The most a child may ever do. Not a mode a task can choose: a later per-task
 * or agent-file override may narrow this, never widen it, which is what keeps
 * the only widening switch the one the user presses in `/broodmother`.
 */
export const PERMISSIONS = ["read-only", "read-write"] as const;
export type Permissions = (typeof PERMISSIONS)[number];

export interface SubagentSettings {
  readonly permissions: Permissions;
  readonly model: ModelChoice;
  readonly thinking: ThinkingChoice;
  readonly concurrency: number;
  readonly maxTurns: number;
  readonly maxTasks: number;
}

/** Both bounds are the menu's range as well as the file's. */
export const MIN_CONCURRENCY = 1;
export const MAX_CONCURRENCY = 8;
export const MIN_TURNS = 1;
export const MAX_TURNS = 200;
export const MIN_TASKS = 1;

/**
 * The ceiling on the batch cap, and the tool schema's `maxItems`. Past sixteen
 * the orchestrator is describing a program rather than delegating, and every
 * task costs a session. The `maxTasks` setting tightens it further; nothing
 * widens it, because the schema is fixed at load and cannot be rewritten per
 * call.
 */
export const MAX_TASKS = 16;

export const DEFAULT_SETTINGS: SubagentSettings = {
  permissions: "read-only",
  model: INHERIT,
  thinking: INHERIT,
  concurrency: 3,
  maxTurns: 30,
  maxTasks: MAX_TASKS,
};

const CONFIG_ENV = "PI_BROODMOTHER_CONFIG";

export function getSettingsPath(): string {
  return process.env[CONFIG_ENV] ?? join(getAgentDir(), "extensions", "pi-broodmother.json");
}

/** Parses the settings file text; the per-field decoders below validate the shape. */
const decodeJson = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Unknown));

/**
 * A model id is any non-empty string here. Whether it names a model that
 * actually exists is not a question this schema can answer, and asking it twice
 * in two places would let the two answers disagree. Resolution owns it.
 */
const decodeRecord = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown));
const decodePermissions = Schema.decodeUnknownOption(Schema.Literals(PERMISSIONS));
const decodeModel = Schema.decodeUnknownOption(Schema.String);
const decodeThinking = Schema.decodeUnknownOption(Schema.Literals([INHERIT, ...THINKING_LEVELS]));
const decodeConcurrency = Schema.decodeUnknownOption(
  Schema.Int.check(Schema.isBetween({ minimum: MIN_CONCURRENCY, maximum: MAX_CONCURRENCY })),
);
const decodeMaxTurns = Schema.decodeUnknownOption(
  Schema.Int.check(Schema.isBetween({ minimum: MIN_TURNS, maximum: MAX_TURNS })),
);
const decodeMaxTasks = Schema.decodeUnknownOption(
  Schema.Int.check(Schema.isBetween({ minimum: MIN_TASKS, maximum: MAX_TASKS })),
);

type ReadOutcome =
  | { readonly kind: "missing" }
  | { readonly kind: "failed"; readonly warning: string }
  | { readonly kind: "read"; readonly text: string };

export interface LoadedSettings {
  readonly settings: SubagentSettings;
  /** Everything the file got wrong. The caller reports these once. */
  readonly warnings: readonly string[];
}

type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { readonly [key: string]: JsonValue };

/**
 * Decodes field by field rather than as one struct, so a single bad value costs
 * that field and nothing else. Decoding the whole object at once would throw
 * away three good settings because someone typed a concurrency of 99.
 */
export function decodeSettings(input: unknown): LoadedSettings {
  let raw: unknown = input;
  if (typeof input === "string") {
    const parsed = decodeJson(input);
    if (Result.isFailure(parsed)) {
      return {
        settings: DEFAULT_SETTINGS,
        warnings: [`settings file is not valid JSON: ${messageFor(parsed.failure)}`],
      };
    }
    raw = parsed.success;
  }
  const record = decodeRecord(raw);
  if (Option.isNone(record)) {
    return { settings: DEFAULT_SETTINGS, warnings: ["settings file is not an object"] };
  }
  const fields = record.value;

  const warnings: string[] = [];

  const take = <A>(key: string, decode: (value: JsonValue) => Option.Option<A>, fallback: A): A => {
    if (!Object.hasOwn(fields, key)) {
      return fallback;
    }
    // SAFETY: fields[key] is a JSON value from the parsed file; decoding validates its shape before use.
    const decoded = decode(fields[key] as JsonValue);
    if (Option.isNone(decoded)) {
      warnings.push(`${key} is out of range, using ${String(fallback)}`);
      return fallback;
    }
    return decoded.value;
  };

  return {
    settings: {
      permissions: take("permissions", decodePermissions, DEFAULT_SETTINGS.permissions),
      model: take("model", decodeModel, DEFAULT_SETTINGS.model),
      thinking: take("thinking", decodeThinking, DEFAULT_SETTINGS.thinking),
      concurrency: take("concurrency", decodeConcurrency, DEFAULT_SETTINGS.concurrency),
      maxTurns: take("maxTurns", decodeMaxTurns, DEFAULT_SETTINGS.maxTurns),
      maxTasks: take("maxTasks", decodeMaxTasks, DEFAULT_SETTINGS.maxTasks),
    },
    warnings,
  };
}

/**
 * A missing file is the normal first run. A file that exists but cannot be read
 * or parsed falls back to defaults and says why, rather than failing: an
 * unreadable settings file is not worth taking the extension load with it.
 */
export const loadSettings = Effect.fn("Settings.load")(function* (path: string) {
  const read = yield* Effect.tryPromise({
    try: async (): Promise<ReadOutcome> => ({ kind: "read", text: await readFile(path, "utf8") }),
    catch: (cause): SettingsReadError =>
      new SettingsReadError({
        path,
        message: messageFor(cause),
        missing: isMissingFile(cause),
      }),
  }).pipe(
    // Handled here rather than in a transform below because the two failures
    // part ways: a missing file is the first run and says nothing, while any
    // other read failure is worth a warning. An outer pipe cannot tell them
    // apart from the same error channel.
    Effect.catchTag("SettingsReadError", (failure): Effect.Effect<ReadOutcome> =>
      failure.missing
        ? Effect.succeed({ kind: "missing" })
        : Effect.succeed({
            kind: "failed",
            warning: `could not read ${path}: ${failure.message}`,
          }),
    ),
  );

  if (read.kind === "missing") {
    return { settings: DEFAULT_SETTINGS, warnings: [] };
  }
  if (read.kind === "failed") {
    return { settings: DEFAULT_SETTINGS, warnings: [read.warning] };
  }

  return decodeSettings(read.text);
});

export const saveSettings = Effect.fn("Settings.save")(function* (
  settings: SubagentSettings,
  path: string,
) {
  yield* Effect.tryPromise({
    try: async () => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
    },
    catch: (cause) => new SettingsWriteError({ path, message: messageFor(cause) }),
  });
});

/**
 * Builds the settings service for one file path. The path arrives as an
 * argument so an embedding or a test can point the service somewhere else; the
 * default resolves it the way the session always has. This is the only place
 * that read happens, so the environment lookup stays in `getSettingsPath` and
 * nowhere else in the package.
 */
const makeSettings = Effect.fn("Settings.make")(function* (path: string = getSettingsPath()) {
  const loaded = yield* loadSettings(path);
  const ref = yield* Ref.make(loaded.settings);

  /**
   * Memory first, then disk. A failed write leaves the panel showing what
   * the user chose and reports the failure, which beats silently reverting
   * a row under their cursor.
   */
  const update = Effect.fn("Settings.update")(function* (next: SubagentSettings) {
    yield* Ref.set(ref, next);
    yield* saveSettings(next, path);
  });

  return {
    current: Ref.get(ref),
    warnings: loaded.warnings,
    path,
    update,
  };
});

export class Settings extends Context.Service<
  Settings,
  {
    /** What the settings are right now. Applies live; nothing caches it. */
    readonly current: Effect.Effect<SubagentSettings>;
    /** Everything wrong with the file at load, for the caller to report once. */
    readonly warnings: readonly string[];
    /** The file the settings came from, printed so it can be hand-edited. */
    readonly path: string;
    update(next: SubagentSettings): Effect.Effect<void, SettingsWriteError>;
  }
>()("pi-broodmother/Settings") {
  /** The layer for the session's settings file, resolved once at build. */
  static readonly layer: Layer.Layer<Settings> = Layer.effect(this, makeSettings());
}

/**
 * A settings service backed by one explicit file. Tests point it at a temp
 * path; an embedding that keeps its settings elsewhere does the same.
 */
export const settingsLayerFor = (path: string): Layer.Layer<Settings> =>
  Layer.effect(Settings, makeSettings(path));

/** A Node fs error for a path that does not exist, as opposed to one that is broken. */
export function isMissingFile(cause: unknown): boolean {
  return Predicate.hasProperty(cause, "code") && cause.code === "ENOENT";
}

function messageFor(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
