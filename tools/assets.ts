#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { Command, Option } from "commander";
import { parse } from "yaml";
import { run } from "./lib/cli.ts";
import { run as spawn } from "./lib/exec.ts";
import { assetsApp, assetsBucket } from "./lib/k8s/assets.ts";
import { readSecret, secretPath } from "./lib/secrets/local.ts";

interface Credentials {
  accountId: string;
  accountKey: string;
  encryptionKey: string;
}

// the assets bucket's credentials: its section of the `apps` secrets this machine holds
export const credentials = (apps: string): Credentials => {
  const section = parse(apps)?.[assetsApp];
  const keys = {
    accountId: "backblaze-application-key-id",
    accountKey: "backblaze-application-key",
    encryptionKey: "encryption-key",
  } as const;
  const missing = Object.values(keys).filter((key) => !section?.[key]);
  if (missing.length > 0) {
    throw new Error(
      `the '${assetsApp}' section of the apps secrets has no ${missing.join(", ")}: run \`just secrets pull apps\``,
    );
  }
  return {
    accountId: section[keys.accountId],
    accountKey: section[keys.accountKey],
    encryptionKey: section[keys.encryptionKey],
  };
};

// rclone's configuration, as environment variables. `raw` is Backblaze as it is, and `assets` the
// bucket, decrypted. the names of files are encrypted and the names of directories aren't: they are
// the apps' folders (see sync-assets.sh). `obscured` is the encryption key as `rclone obscure` writes it
export const rcloneEnv = (
  { accountId, accountKey }: Credentials,
  obscured: string,
): Record<string, string> => {
  return {
    RCLONE_CONFIG_RAW_TYPE: "b2",
    RCLONE_CONFIG_RAW_ACCOUNT: accountId,
    RCLONE_CONFIG_RAW_KEY: accountKey,
    RCLONE_CONFIG_ASSETS_TYPE: "crypt",
    RCLONE_CONFIG_ASSETS_REMOTE: `raw:${assetsBucket}`,
    RCLONE_CONFIG_ASSETS_DIRECTORY_NAME_ENCRYPTION: "false",
    RCLONE_CONFIG_ASSETS_PASSWORD: obscured,
  };
};

// where the web GUI is served, unless --port says otherwise: the same every time, so that a browser
// (or the devcontainer's port forwarding) can rely on it
export const defaultPort = 5580;

// the arguments of `rclone gui`: the GUI on `port` and the API it uses on the next one, both on
// this machine alone. there is no browser to open in a devcontainer: rclone prints the login link
export const guiArgs = (port: number): string[] => {
  if (!Number.isInteger(port) || port < 1 || port > 65534) {
    throw new Error(`port ${port} must be a whole number from 1 to 65534`);
  }
  return [
    "gui",
    "--no-open-browser",
    "--addr",
    `127.0.0.1:${port}`,
    "--api-addr",
    `127.0.0.1:${port + 1}`,
  ];
};

// the key goes in on stdin: not in the process list
const obscure = (password: string): string => {
  const result = spawnSync("rclone", ["obscure", "-"], {
    input: password,
    encoding: "utf-8",
  });
  if (result.error || result.status !== 0) {
    throw new Error(
      `rclone obscure failed: ${result.error?.message ?? result.stderr.trim()}`,
    );
  }
  return result.stdout.trim();
};

const program = new Command()
  .name("assets")
  .description(
    "rclone over the assets, which are encrypted in Backblaze. `assets:` is the bucket, decrypted: file names and contents are encrypted and decrypted as they are written and read, and each app has a folder. `raw:` is Backblaze as it is, to see the encrypted names",
  )
  .argument(
    "[rclone-args...]",
    "passed to rclone (default: its web GUI, see --port)",
  )
  .addOption(
    new Option(
      "--port <port>",
      "the port of the web GUI, and the next one for its API (when no rclone arguments are given)",
    )
      .env("ASSETS_PORT")
      .default(String(defaultPort)),
  )
  .helpOption(false)
  .allowUnknownOption()
  .passThroughOptions()
  .addHelpText(
    "after",
    `
examples:
  just assets                      # the web GUI, on port ${defaultPort}
  just assets --port 6000          # ... on another port
  just assets lsf assets:llama-cpp
  just assets copy ./model.gguf assets:llama-cpp
  just assets moveto assets:llama-cpp/a.gguf assets:llama-cpp/b.gguf
  just assets ncdu assets:
  just assets lsf raw:homelab-assets-698966/llama-cpp`,
  )
  .action(async (given: string[], o: { port: string }) => {
    const args = given.length > 0 ? given : guiArgs(Number(o.port));
    const creds = credentials(readSecret(secretPath("apps")));
    const env = rcloneEnv(creds, obscure(creds.encryptionKey));
    await spawn("rclone", args, { interactive: true, env });
  });

if (import.meta.main) {
  await run(program);
}
