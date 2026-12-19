import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { zotConfig } from "./lib/registry/config.ts";
import {
  checkUsers,
  htpasswdLine,
  issueTokens,
  newToken,
} from "./lib/registry/tokens.ts";

const root = mkdtempSync(join(tmpdir(), "registry-"));
after(() => rmSync(root, { recursive: true, force: true }));

// whether htpasswd accepts a password for a user of a line
const accepts = (line: string, user: string, password: string) => {
  const file = join(root, "htpasswd");
  writeFileSync(file, `${line}\n`);
  return (
    spawnSync("htpasswd", ["-vi", file, user], { input: password }).status === 0
  );
};

describe("config", () => {
  const users = { "homelab-images": "homelab/images", docs: "site/docs" };
  const config = zotConfig(users);

  test("serves TLS, from the files the container is given", () => {
    assert.deepEqual(config.http.tls, {
      cert: "/etc/zot/tls.crt",
      key: "/etc/zot/tls.key",
    });
    assert.deepEqual(config.http.auth, {
      htpasswd: { path: "/etc/zot/htpasswd" },
    });
    assert.equal(config.storage.rootDirectory, "/var/lib/registry");
  });

  test("gives a big upload longer than zot's minute", () => {
    assert.equal(config.http.readTimeout, "1h");
    assert.equal(config.http.writeTimeout, "1h");
  });

  test("lets anyone pull, and a user push under its path only", () => {
    const repositories = config.http.accessControl.repositories;
    const read = { defaultPolicy: ["read"], anonymousPolicy: ["read"] };
    assert.deepEqual(repositories["**"], read);
    assert.deepEqual(repositories["homelab/images/**"], {
      ...read,
      policies: [
        { users: ["homelab-images"], actions: ["read", "create", "update"] },
      ],
    });
    assert.deepEqual(Object.keys(repositories), [
      "**",
      "homelab/images/**",
      "site/docs/**",
    ]);
  });

  test("lets users that share a path push to it", () => {
    const { repositories } = zotConfig({ a: "x/y", b: "x/y" }).http
      .accessControl;
    assert.deepEqual(repositories["x/y/**"].policies?.[0].users, ["a", "b"]);
  });

  test("lets a user of * push to every repository, including under narrower paths", () => {
    const { repositories } = zotConfig({ me: "*", a: "x/y" }).http
      .accessControl;
    assert.deepEqual(repositories["**"].policies, [
      { users: ["me"], actions: ["read", "create", "update"] },
    ]);
    assert.deepEqual(repositories["x/y/**"].policies?.[0].users, ["a", "me"]);
    assert.deepEqual(Object.keys(repositories), ["**", "x/y/**"]);
  });

  test("lets a user of a path push to the paths under it, and not the other way", () => {
    const { repositories } = zotConfig({
      "homelab-images": "homelab",
      bfiola: "homelab/images",
      testing: "*",
    }).http.accessControl;
    const users = (key: string) => repositories[key].policies?.[0].users;
    assert.deepEqual(users("**"), ["testing"]);
    assert.deepEqual(users("homelab/**"), ["homelab-images", "testing"]);
    assert.deepEqual(users("homelab/images/**"), [
      "homelab-images",
      "bfiola",
      "testing",
    ]);
  });

  test("keeps a path apart from one that only starts like it", () => {
    const { repositories } = zotConfig({ a: "ho", b: "ho/me", c: "home" }).http
      .accessControl;
    assert.deepEqual(repositories["home/**"].policies?.[0].users, ["c"]);
    assert.deepEqual(repositories["ho/me/**"].policies?.[0].users, ["a", "b"]);
  });

  test("lets a user push to several paths", () => {
    const { repositories } = zotConfig({ a: ["x/y", "z"], b: "z" }).http
      .accessControl;
    assert.deepEqual(repositories["x/y/**"].policies?.[0].users, ["a"]);
    assert.deepEqual(repositories["z/**"].policies?.[0].users, ["a", "b"]);
    assert.deepEqual(Object.keys(repositories), ["**", "x/y/**", "z/**"]);
  });

  test("refuses a user with nowhere to push", () => {
    assert.throws(() => zotConfig({ a: [] }), /a has no repository/);
  });

  test("lets only read where no user is of every repository", () => {
    const { repositories } = zotConfig({ a: "x/y" }).http.accessControl;
    assert.equal(repositories["**"].policies, undefined);
  });

  test("refuses a path that is not a repository's", () => {
    for (const bad of ["", "/x", "x/", "X", "x//y", "x/**", "x y", "**"]) {
      assert.throws(
        () => zotConfig({ a: bad }),
        /is not a repository path/,
        bad,
      );
    }
  });

  test("keeps the last 5 pushed, and what was pushed or pulled in the last week", () => {
    const [policy] = config.storage.retention.policies;
    assert.deepEqual(policy.repositories, ["**"]);
    assert.deepEqual(policy.keepTags, [
      {
        mostRecentlyPushedCount: 5,
        pushedWithin: "168h",
        pulledWithin: "168h",
      },
    ]);
    assert.equal(config.storage.gc, true);
  });

  test("only logs what retention would remove, until it is told to", () => {
    assert.equal(config.storage.retention.dryRun, true);
    assert.equal(
      zotConfig(users, { enforceRetention: true }).storage.retention.dryRun,
      false,
    );
  });
});

describe("users", () => {
  test("are names of a repository", () => {
    assert.doesNotThrow(() => checkUsers(["homelab", "my-app", "a.b_c"]));
    for (const bad of ["Homelab", "a/b", "", "-x", "a b"]) {
      assert.throws(() => checkUsers([bad]), /is not a user name/, bad);
    }
    assert.throws(() => checkUsers(["a", "a"]), /listed twice/);
  });
});

describe("htpasswdLine", () => {
  test("is a bcrypt hash that its password opens, and no other does", () => {
    const line = htpasswdLine("ci", "secret");
    assert.match(line, /^ci:\$2y\$\d\d\$.{53}$/);
    assert.equal(accepts(line, "ci", "secret"), true);
    assert.equal(accepts(line, "ci", "other"), false);
  });
});

describe("issueTokens", () => {
  test("makes a token and its line for every user, or for those named", () => {
    const all = issueTokens(["a", "b"], []);
    assert.deepEqual(
      all.map((t) => t.user),
      ["a", "b"],
    );
    assert.match(all[0].token, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(all[0].token, all[1].token);
    assert.deepEqual(
      issueTokens(["a", "b"], ["b", "b"]).map((t) => t.user),
      ["b"],
    );
  });

  test("makes a line that opens with its token, and with no other", () => {
    const [{ user, token, line }] = issueTokens(["a"], []);
    assert.equal(accepts(line, user, token), true);
    assert.equal(accepts(line, user, newToken()), false);
  });

  test("makes new tokens each time", () => {
    assert.notEqual(
      issueTokens(["a"], [])[0].token,
      issueTokens(["a"], [])[0].token,
    );
  });

  test("refuses a user it doesn't know, and having none to make tokens for", () => {
    assert.throws(
      () => issueTokens(["a", "b"], ["c"]),
      /no user 'c' \(have: a, b\)/,
    );
    assert.throws(() => issueTokens([], []), /there are no users/);
  });
});

const registry = (args: string[]) =>
  new Promise<{ stdout: string; stderr: string; code: number }>((resolve) => {
    execFile(
      "node",
      [join(import.meta.dirname, "registry.ts"), ...args],
      (error, stdout, stderr) =>
        resolve({ stdout, stderr, code: error ? (error.code as number) : 0 }),
    );
  });

describe("cli", () => {
  test("prints each user's token and htpasswd entry", async () => {
    const result = await registry(["token"]);
    assert.equal(result.code, 0, result.stderr);
    const [first] = result.stdout.split("\n\n");
    const [user, separator, token, entry] = first.split("\n");
    assert.match(user, /^[a-z0-9._-]+$/);
    assert.match(separator, /^-+$/);
    assert.match(token, /^token: [A-Za-z0-9_-]{43}$/);
    assert.match(entry, new RegExp(`^htpasswd: ${user}:\\$2y\\$`));
    assert.equal(result.stderr, "");
  });

  test("prints the configuration as json", async () => {
    const result = await registry(["config"]);
    assert.equal(result.code, 0, result.stderr);
    const config = JSON.parse(result.stdout);
    assert.equal(config.storage.retention.dryRun, true);
    assert.equal(config.http.tls.cert, "/etc/zot/tls.crt");
  });

  test("enforces retention when asked", async () => {
    const result = await registry(["config", "--enforce-retention"]);
    assert.equal(JSON.parse(result.stdout).storage.retention.dryRun, false);
  });
});
