import { readFileSync } from "node:fs";
import { join } from "node:path";

// the app whose section of the `apps` file holds the assets bucket's credentials
export const assetsApp = "assets";

export const assetKeys = [
  "backblaze-application-key",
  "backblaze-application-key-id",
  "encryption-key",
] as const;

// the encrypted bucket of every app's assets, at `/<app>`
export const assetsBucket = "homelab-assets-698966";

// the group of pods that sync assets, which the network policy lets reach backblaze
export const assetsSyncGroup = "assets-sync";

export const assetsSyncScript = () =>
  readFileSync(join(import.meta.dirname, "sync-assets.sh"), "utf-8");

export interface SyncAssetsOptions {
  // the directory of the volume to keep in step with the bucket: anything else in it is deleted
  // (default: the volume's root)
  to?: string;
  // the folder of the assets bucket to copy: an app's, or one in it (default: the app's own)
  from?: string;
  // copy only these files of `from` (default: everything in it)
  files?: string[];
}

// a path of the bucket or the volume, without the slashes around it
export const assetsPath = (what: string, path: string): string => {
  const parts = path.split("/").filter((part) => part !== "");
  if (parts.some((part) => part === "." || part === "..")) {
    throw new Error(`${what} '${path}' must not contain '.' or '..'`);
  }
  return parts.join("/");
};
