import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import Database from "better-sqlite3";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import type { StorageBackend } from "@/lib/storage/types";
import { ConfigError, FileSystemError, tryFileRead, tryParseJson } from "@/lib/effect/cli";

export type ProfileMode = "direct" | "remote";

export interface DirectProfile {
  attachmentsRoot?: string;
  backend: StorageBackend;
  connectionString?: string;
  databasePath?: string;
  name: string;
  mode: "direct";
  userId: string;
}

export interface RemoteProfile {
  name: string;
  mode: "remote";
  appUrl: string;
  token: string;
}

export type CacheProfile = DirectProfile | RemoteProfile;

interface CacheConfigFile {
  currentProfileName: string | null;
  profiles: CacheProfile[];
}

function getConfigDir() {
  if (process.env.CACHE_CLI_CONFIG_DIR) {
    return process.env.CACHE_CLI_CONFIG_DIR;
  }

  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "Cache");
  }

  if (process.platform === "win32") {
    return path.join(process.env.LOCALAPPDATA ?? os.homedir(), "Cache");
  }

  return path.join(process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config"), "cache");
}

function getConfigPath() {
  return path.join(getConfigDir(), "profiles.json");
}

function getDefaultDataRoot() {
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "Cache");
  }

  if (process.platform === "win32") {
    return path.join(process.env.LOCALAPPDATA ?? os.homedir(), "Cache");
  }

  return path.join(process.env.XDG_DATA_HOME ?? path.join(os.homedir(), ".local", "share"), "cache");
}

export function getDefaultDatabasePath(profileName = "local") {
  const safeName = profileName.replace(/[^a-zA-Z0-9._-]/g, "-") || "local";
  return path.join(getDefaultDataRoot(), `${safeName}.sqlite`);
}

function readConfig(): CacheConfigFile {
  try {
    const content = readFileSync(getConfigPath(), "utf8");
    const parsed = JSON.parse(content);

    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.profiles)) {
      throw new Error("Expected a profiles array");
    }

    const currentProfileName = typeof parsed.currentProfileName === "string"
      ? parsed.currentProfileName
      : null;

    const rawProfiles: unknown[] = Array.isArray(parsed.profiles) ? parsed.profiles : [];
    const profiles = rawProfiles.filter((profile): profile is CacheProfile => {
      if (!profile || typeof profile !== "object") {
        return false;
      }

      if (!("name" in profile) || !("mode" in profile)) {
        return false;
      }

      if (profile.mode === "direct") {
        return "userId" in profile;
      }

      if (profile.mode === "remote") {
        return "appUrl" in profile && "token" in profile;
      }

      return false;
    });

    if (profiles.length !== rawProfiles.length) {
      throw new Error("Invalid profile entries; repair or restore the configuration before retrying");
    }

    return {
      currentProfileName,
      profiles,
    };
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return { currentProfileName: null, profiles: [] };
    }

    throw new Error(
      `Unable to read Cache configuration at ${getConfigPath()}: ${
        error instanceof Error ? error.message : "unknown error"
      }`
    );
  }
}

function readConfigEffect(): Effect.Effect<CacheConfigFile, FileSystemError> {
  const configPath = getConfigPath();

  return tryFileRead(configPath).pipe(
    Effect.flatMap((content) => tryParseJson<CacheConfigFile>(content, configPath)),
    Effect.flatMap((parsed) => {
      if (!parsed || typeof parsed !== "object") {
        return Effect.succeed({ currentProfileName: null, profiles: [] });
      }

      const currentProfileName = typeof parsed.currentProfileName === "string"
        ? parsed.currentProfileName
        : null;

      const rawProfiles: unknown[] = Array.isArray(parsed.profiles) ? parsed.profiles : [];
      const profiles = rawProfiles.filter((profile): profile is CacheProfile => {
        if (!profile || typeof profile !== "object") {
          return false;
        }

        if (!("name" in profile) || !("mode" in profile)) {
          return false;
        }

        if (profile.mode === "direct") {
          return "userId" in profile;
        }

        if (profile.mode === "remote") {
          return "appUrl" in profile && "token" in profile;
        }

        return false;
      });

      return Effect.succeed({
        currentProfileName,
        profiles,
      });
    }),
    Effect.catchAll((error) => {
      // If file doesn't exist or is invalid, return empty config
      if (error.operation === "read" || error.operation === "parse") {
        return Effect.succeed({ currentProfileName: null, profiles: [] });
      }
      return Effect.fail(error);
    })
  );
}

function writeConfig(config: CacheConfigFile) {
  const configPath = getConfigPath();
  const temporaryPath = `${configPath}.${process.pid}.tmp`;
  writeFileSync(temporaryPath, `${JSON.stringify(config, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  renameSync(temporaryPath, configPath);
}

// SQLite is already a CLI dependency. Its exclusive writer lock is released
// by the OS even if a process dies. Keep every read/modify/rename synchronous
// inside the transaction; no asynchronous work can hold the lock.
function mutateConfig<T>(action: (config: CacheConfigFile) => T): T {
  mkdirSync(getConfigDir(), { recursive: true, mode: 0o700 });
  const lock = new Database(path.join(getConfigDir(), "profiles.lock.sqlite"), { timeout: 5000 });
  try {
    return lock.transaction(() => action(readConfig())).immediate();
  } finally {
    lock.close();
  }
}

function mutationError(error: unknown) {
  return new FileSystemError({
    operation: "write",
    path: getConfigPath(),
    message: error instanceof Error ? error.message : String(error),
  });
}

function notFound(profileName: string) {
  return new ConfigError({ code: "profile_not_found", message: `Profile not found: ${profileName}` });
}

function normalizeRemoteProfile(profile: RemoteProfile): RemoteProfile {
  return {
    ...profile,
    appUrl: new URL(profile.appUrl).toString(),
  };
}

export async function listProfiles() {
  const config = readConfig();
  return config.profiles;
}

export function listProfilesEffect(): Effect.Effect<CacheProfile[], FileSystemError> {
  return readConfigEffect().pipe(
    Effect.map((config) => config.profiles)
  );
}

export async function createProfile(profile: CacheProfile) {
  return mutateConfig((config) => {
    const nextProfile = profile.mode === "remote" ? normalizeRemoteProfile(profile) : profile;
    const remainingProfiles = config.profiles.filter((item) => item.name !== nextProfile.name);
    writeConfig({
      currentProfileName: config.currentProfileName ?? nextProfile.name,
      profiles: [...remainingProfiles, nextProfile],
    });
    return nextProfile;
  });
}

export function createProfileEffect(profile: CacheProfile): Effect.Effect<CacheProfile, FileSystemError> {
  return Effect.tryPromise({ try: () => createProfile(profile), catch: mutationError });
}

// Unlike login/upsert, init must never replace an owner or database chosen
// concurrently by another process. Check again under the writer lock.
export async function initDirectProfile(profile: DirectProfile, matches: (existing: CacheProfile) => boolean) {
  return mutateConfig((config) => {
    const existing = config.profiles.find((item) => item.name === profile.name);
    if (existing && !matches(existing)) {
      throw new Error(`Profile '${profile.name}' already exists with a different configuration. Use a new profile name.`);
    }
    const result = existing ?? profile;
    writeConfig({
      currentProfileName: profile.name,
      profiles: existing ? config.profiles : [...config.profiles, profile],
    });
    return result;
  });
}

export async function setCurrentProfile(profileName: string) {
  return mutateConfig((config) => {
    const match = config.profiles.find((profile) => profile.name === profileName);
    if (!match) throw notFound(profileName);
    writeConfig({ ...config, currentProfileName: profileName });
    return match;
  });
}

export function setCurrentProfileEffect(profileName: string): Effect.Effect<CacheProfile, ConfigError | FileSystemError> {
  return Effect.tryPromise({
    try: () => setCurrentProfile(profileName),
    catch: (error) => error instanceof ConfigError ? error : mutationError(error),
  });
}

export async function getCurrentProfile() {
  const config = readConfig();

  if (!config.currentProfileName) {
    return null;
  }

  return config.profiles.find((profile) => profile.name === config.currentProfileName) ?? null;
}

export function getCurrentProfileEffect(): Effect.Effect<CacheProfile | null, FileSystemError> {
  return readConfigEffect().pipe(
    Effect.map((config) => {
      if (!config.currentProfileName) {
        return null;
      }

      return config.profiles.find((profile) => profile.name === config.currentProfileName) ?? null;
    })
  );
}

export async function getProfile(profileName: string) {
  const config = readConfig();
  return config.profiles.find((profile) => profile.name === profileName) ?? null;
}

export function getProfileEffect(
  profileName: string
): Effect.Effect<CacheProfile | null, FileSystemError> {
  return readConfigEffect().pipe(
    Effect.map((config) =>
      config.profiles.find((profile) => profile.name === profileName) ?? null
    )
  );
}

export async function updateProfile(profileName: string, updater: (profile: CacheProfile) => CacheProfile) {
  return mutateConfig((config) => {
    const match = config.profiles.find((profile) => profile.name === profileName);
    if (!match) throw notFound(profileName);
    const nextProfile = updater(match);
    const profiles = config.profiles.map((profile) => profile.name === profileName ? nextProfile : profile);
    writeConfig({ currentProfileName: config.currentProfileName, profiles });
    return nextProfile;
  });
}

export function updateProfileEffect(
  profileName: string, updater: (profile: CacheProfile) => CacheProfile,
): Effect.Effect<CacheProfile, ConfigError | FileSystemError> {
  return Effect.tryPromise({
    try: () => updateProfile(profileName, updater),
    catch: (error) => error instanceof ConfigError ? error : mutationError(error),
  });
}

export async function deleteProfile(profileName: string) {
  return mutateConfig((config) => {
    const profiles = config.profiles.filter((profile) => profile.name !== profileName);
    const currentProfileName = config.currentProfileName === profileName ? profiles[0]?.name ?? null : config.currentProfileName;
    writeConfig({ currentProfileName, profiles });
  });
}

export function deleteProfileEffect(profileName: string): Effect.Effect<void, FileSystemError> {
  return Effect.tryPromise({ try: () => deleteProfile(profileName), catch: mutationError });
}
