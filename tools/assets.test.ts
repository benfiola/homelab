import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { credentials, defaultPort, guiArgs, rcloneEnv } from "./assets.ts";
import { hasCommand } from "./lib/testing.ts";

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const apps = `
assets:
  backblaze-application-key-id: id
  backblaze-application-key: key
  encryption-key: secret
other:
  encryption-key: not-this
`;

describe("credentials", () => {
  test("come from the assets section of the apps secrets", () => {
    assert.deepEqual(credentials(apps), {
      accountId: "id",
      accountKey: "key",
      encryptionKey: "secret",
    });
  });

  test("a section that lacks keys is an error naming them", () => {
    assert.throws(
      () => credentials("assets:\n  encryption-key: x\n"),
      /no backblaze-application-key-id, backblaze-application-key:/,
    );
    assert.throws(() => credentials("other: {}\n"), /no backblaze-application/);
  });
});

describe("rcloneEnv", () => {
  const creds = credentials(apps);

  test("decrypts the bucket, leaving the names of directories as they are", () => {
    const env = rcloneEnv(creds, "obscured");
    assert.equal(env.RCLONE_CONFIG_RAW_TYPE, "b2");
    assert.equal(env.RCLONE_CONFIG_RAW_ACCOUNT, "id");
    assert.equal(env.RCLONE_CONFIG_RAW_KEY, "key");
    assert.equal(env.RCLONE_CONFIG_ASSETS_TYPE, "crypt");
    assert.equal(env.RCLONE_CONFIG_ASSETS_REMOTE, "raw:homelab-assets-698966");
    assert.equal(env.RCLONE_CONFIG_ASSETS_DIRECTORY_NAME_ENCRYPTION, "false");
    assert.equal(env.RCLONE_CONFIG_ASSETS_PASSWORD, "obscured");
    assert.ok(!Object.values(env).includes("secret"));
  });
});

describe("guiArgs", () => {
  test("serve the GUI and its API on this machine alone, on ports that stay the same", () => {
    assert.deepEqual(guiArgs(defaultPort), [
      "gui",
      "--no-open-browser",
      "--addr",
      "127.0.0.1:5580",
      "--api-addr",
      "127.0.0.1:5581",
    ]);
    assert.equal(guiArgs(6000)[3], "127.0.0.1:6000");
    assert.equal(guiArgs(6000)[5], "127.0.0.1:6001");
  });

  test("a port that can't be used is an error", () => {
    for (const port of [0, 65535, 70000, 1.5, Number.NaN]) {
      assert.throws(() => guiArgs(port), /must be a whole number/);
    }
  });
});

describe(
  "the command",
  { skip: !hasCommand("rclone") && "rclone is not installed" },
  () => {
    test("reads and writes through the decrypting remote, over a local stand-in for the bucket", () => {
      // the same remotes, with the bucket a directory: what lands there is encrypted
      const dir = mkdtempSync(join(tmpdir(), "assets-"));
      dirs.push(dir);
      const home = join(dir, "home");
      const secrets = join(home, "apps.yaml");
      spawnSync("mkdir", ["-p", join(dir, "bucket"), home]);
      writeFileSync(secrets, apps);
      chmodSync(secrets, 0o600);
      const source = join(dir, "hello.txt");
      writeFileSync(source, "hello");

      const env = {
        ...process.env,
        HOMELAB_DIR: home,
      };
      // the b2 remote is swapped for a local one by rclone's own environment, which the tool sets
      // after this: so drive rclone with the environment the tool would build
      const built = rcloneEnv(credentials(apps), obscureForTest("secret"));
      const local = {
        ...env,
        ...built,
        RCLONE_CONFIG_RAW_TYPE: "alias",
        RCLONE_CONFIG_RAW_REMOTE: join(dir, "bucket"),
      };
      const copy = spawnSync("rclone", ["copy", source, "assets:app"], {
        env: local,
        encoding: "utf-8",
      });
      assert.equal(copy.status, 0, copy.stderr);
      const listed = spawnSync("rclone", ["lsf", "assets:app"], {
        env: local,
        encoding: "utf-8",
      });
      assert.equal(listed.stdout.trim(), "hello.txt");
      const raw = spawnSync(
        "rclone",
        ["lsf", "raw:homelab-assets-698966/app"],
        {
          env: local,
          encoding: "utf-8",
        },
      );
      assert.notEqual(raw.stdout.trim(), "hello.txt");
      assert.ok(raw.stdout.trim().length > 0);
    });
  },
);

function obscureForTest(password: string): string {
  return spawnSync("rclone", ["obscure", "-"], {
    input: password,
    encoding: "utf-8",
  }).stdout.trim();
}
