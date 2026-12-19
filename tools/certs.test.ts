import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { hosts } from "./lib/certs/hosts.ts";
import { capture } from "./lib/exec.ts";
import {
  createCa,
  expiry,
  notAfter,
  signLeaf,
  type KeyPair,
} from "./lib/certs/openssl.ts";

const root = mkdtempSync(join(tmpdir(), "certs-cli-"));
after(() => rmSync(root, { recursive: true, force: true }));

// a small key: these tests make several, and don't need a strong one
const bits = 2048;

describe("the CA", () => {
  let ca: KeyPair;
  before(async () => {
    ca = await createCa({ bits });
  });

  test("expires at the end of 2037", async () => {
    assert.equal((await expiry(ca.cert)).getTime(), notAfter.getTime());
  });

  test("may sign only for its domains", async () => {
    const dir = mkdtempSync(join(root, "text-"));
    writeFileSync(join(dir, "ca.crt"), ca.cert);
    const text = await capture("openssl", [
      "x509",
      "-noout",
      "-text",
      "-in",
      join(dir, "ca.crt"),
    ]);
    assert.match(text, /X509v3 Name Constraints: critical/);
    assert.match(text, /DNS:fiola\.dev/);
    assert.match(text, /DNS:cluster\.local/);
    assert.match(text, /CA:TRUE, pathlen:0/);
  });

  test("signs a certificate for one of them", async () => {
    const until = new Date("2030-01-01T00:00:00Z");
    const leaf = await signLeaf(ca, ["nas.fiola.dev", "192.168.1.5"], until, {
      bits,
    });
    assert.equal((await expiry(leaf.cert)).getTime(), until.getTime());
    assert.match(leaf.key, /PRIVATE KEY/);
  });

  test("won't sign for a name outside of them", async () => {
    await assert.rejects(
      signLeaf(ca, ["example.com"], new Date("2030-01-01T00:00:00Z"), {
        bits,
      }),
      /example\.com would not be accepted/,
    );
  });

  test("needs a name to sign for", () => {
    assert.throws(
      () => signLeaf(ca, [], new Date("2030-01-01T00:00:00Z")),
      /at least one name/,
    );
  });
});

const day = 24 * 60 * 60 * 1000;
const home = join(root, "home");
const ca = join(home, "ca.yaml");
const out = join(root, "out");
const certs = (args: string[]) =>
  new Promise<{ stdout: string; stderr: string; code: number }>((resolve) => {
    execFile(
      "node",
      [join(import.meta.dirname, "certs.ts"), ...args],
      { env: { ...process.env, HOMELAB_DIR: home } },
      (error, stdout, stderr) =>
        resolve({ stdout, stderr, code: error ? (error.code as number) : 0 }),
    );
  });

const mode = (file: string) => statSync(file).mode & 0o777;

describe("cli", () => {
  beforeEach(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
    mkdirSync(home, { recursive: true, mode: 0o700 });
  });

  test("makes the CA in the ca secrets", async () => {
    const result = await certs(["ca"]);
    assert.equal(result.code, 0, result.stderr);
    const text = readFileSync(ca, "utf-8");
    assert.match(text, /^crt: \|-?\n\s+-----BEGIN CERTIFICATE-----/);
    assert.match(text, /\nkey: \|-?\n\s+-----BEGIN PRIVATE KEY-----/);
    assert.equal(mode(ca), 0o600);
    assert.match(result.stdout, /expires 2037-12-31/);
  });

  test("won't replace a CA", async () => {
    assert.equal((await certs(["ca"])).code, 0);
    const before = readFileSync(ca, "utf-8");
    const result = await certs(["ca"]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /has a CA already/);
    assert.equal(readFileSync(ca, "utf-8"), before);
  });

  test("signs the hosts, into a directory each, and reports their expiry", async () => {
    assert.equal((await certs(["ca"])).code, 0);
    const result = await certs(["sign", "nas", "--out", out]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(
      result.stdout,
      /^nas {2}nas\.fiola\.dev {2}\d{4}-\d\d-\d\d \((799|800) days\)/,
    );
    for (const file of ["tls.crt", "tls.key", "ca.crt"]) {
      assert.equal(existsSync(join(out, "nas", file)), true, file);
    }
    assert.equal(mode(join(out, "nas", "tls.key")), 0o600);
    assert.equal(mode(join(out, "nas")), 0o700);
    assert.equal(existsSync(join(out, "router")), false);
  });

  test("signs leaves that macOS accepts: 825 days at most", async () => {
    assert.equal((await certs(["ca"])).code, 0);
    assert.equal((await certs(["sign", "registry", "--out", out])).code, 0);
    const text = await capture("openssl", [
      "x509",
      "-noout",
      "-dates",
      "-in",
      join(out, "registry", "tls.crt"),
    ]);
    const [from, to] = [/notBefore=(.*)/, /notAfter=(.*)/].map((re) =>
      new Date(re.exec(text)![1]).getTime(),
    );
    const days = (to - from) / day;
    assert.ok(days > 790 && days <= 825, `${days} days`);
  });

  test("shows the CA's certificate", async () => {
    assert.equal((await certs(["ca"])).code, 0);
    const result = await certs(["show"]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /^-----BEGIN CERTIFICATE-----/);
    assert.doesNotMatch(result.stdout, /PRIVATE KEY/);
  });

  test("reports when everything expires", async () => {
    assert.equal((await certs(["ca"])).code, 0);
    assert.equal((await certs(["sign", "nas", "--out", out])).code, 0);
    const result = await certs(["status", "--out", out]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /^ca {8,}2037-12-31/m);
    assert.match(result.stdout, /^nas {7,}\d{4}-\d\d-\d\d \((799|800) days\)/m);
    assert.match(result.stdout, /^router {2,}not signed/m);
  });

  test("needs a CA to sign with", async () => {
    const result = await certs(["sign", "--out", out]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /no CA in .* yet: run `just certs ca`/);
  });

  test("knows only its hosts", async () => {
    const result = await certs(["sign", "nowhere", "--out", out]);
    assert.equal(result.code, 1);
    assert.match(
      result.stderr,
      new RegExp(
        `no host 'nowhere' \\(have: ${Object.keys(hosts).join(", ")}\\)`,
      ),
    );
  });

  test("takes an empty file (as Bitwarden's new secret is) for no CA", async () => {
    writeFileSync(ca, "", { mode: 0o600 });
    assert.equal((await certs(["sign", "--out", out])).code, 1);
    const result = await certs(["ca"]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(readFileSync(ca, "utf-8"), /^crt:/);
  });

  test("won't use a file with half a CA", async () => {
    writeFileSync(ca, "crt: x\n", { mode: 0o600 });
    const result = await certs(["sign", "--out", out]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /needs both a crt and a key/);
  });
});
