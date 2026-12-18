#!/usr/bin/env node
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Command, Option } from "commander";
import { isMap, parseDocument, type Document } from "yaml";
import { align, run } from "./lib/cli.ts";
import { hosts } from "./lib/certs/hosts.ts";
import {
  createCa,
  expiry,
  signLeaf,
  type KeyPair,
} from "./lib/certs/openssl.ts";
import { readSecret, secretPath, writePrivate } from "./lib/secrets/local.ts";

// the homelab CA: the one root that this machine's devices trust. its key and certificate are the
// `cert-manager` section of the `apps` file, where the cluster reads them from (cert-manager's
// `homelab-ca` issuer), and where this tool does

const section = "cert-manager";
const certKey = "ca-crt";
const keyKey = "ca-key";

const day = 24 * 60 * 60 * 1000;

const appsOption = () =>
  new Option(
    "--apps <file>",
    "the apps secrets, a yaml file (default: ~/.homelab/apps.yaml)",
  ).env("APPS_SECRETS");

interface Options {
  apps?: string;
}

const appsFile = (o: Options) => {
  const file = o.apps ?? secretPath("apps");
  if (!existsSync(file)) {
    throw new Error(
      `no such secrets file: ${file} (run \`just secrets pull\`)`,
    );
  }
  return file;
};

// the file as a document, which keeps the comments and layout of what isn't changed
const readApps = (file: string): Document => {
  const doc = parseDocument(readSecret(file));
  if (doc.errors.length > 0) {
    throw new Error(`${file}: ${doc.errors[0].message}`);
  }
  if (doc.contents !== null && !isMap(doc.contents)) {
    throw new Error(`${file}: expected a yaml mapping`);
  }
  return doc;
};

const readCa = (doc: Document): KeyPair | undefined => {
  const cert = doc.getIn([section, certKey]);
  const key = doc.getIn([section, keyKey]);
  if (cert === undefined && key === undefined) {
    return undefined;
  }
  if (typeof cert !== "string" || typeof key !== "string") {
    throw new Error(
      `the ${section} section has one of ${certKey} and ${keyKey}, but not both`,
    );
  }
  return { cert, key };
};

const requireCa = (file: string): KeyPair => {
  const ca = readCa(readApps(file));
  if (!ca) {
    throw new Error(`there is no CA in ${file} yet: run \`just certs ca\``);
  }
  return ca;
};

const left = (date: Date, now = new Date()) => {
  const days = Math.floor((date.getTime() - now.getTime()) / day);
  return `${date.toISOString().slice(0, 10)} (${days} days)`;
};

const program = new Command()
  .name("certs")
  .description(
    "the homelab CA, and the certificates it signs for the hosts that are set up by hand",
  )
  .showHelpAfterError();

program
  .command("ca")
  .description(
    `make the CA, in the ${section} section of the apps secrets: push them after (just secrets push apps)`,
  )
  .addOption(appsOption())
  .action(async (o: Options) => {
    const file = appsFile(o);
    const doc = readApps(file);
    if (readCa(doc)) {
      throw new Error(
        `${file} has a CA already. replacing it means trusting a new root on every device: remove ${certKey} and ${keyKey} from the ${section} section first, if that's what you want`,
      );
    }
    const ca = await createCa();
    doc.setIn([section, certKey], ca.cert);
    doc.setIn([section, keyKey], ca.key);
    writePrivate(file, String(doc));
    console.log(`wrote the CA to the ${section} section of ${file}`);
    console.log(`it expires ${left(await expiry(ca.cert))}`);
    console.log(
      "install its certificate (`just certs show`) on every device that should trust it",
    );
  });

program
  .command("show")
  .description(
    "print the CA's certificate, for the devices that should trust it",
  )
  .addOption(appsOption())
  .action((o: Options) => {
    process.stdout.write(requireCa(appsFile(o)).cert);
  });

program
  .command("sign")
  .description(
    "sign a certificate for each host (or those named), into <out>/<host>: tls.crt, tls.key and ca.crt, replacing what is there",
  )
  .argument("[host...]", `default: ${Object.keys(hosts).join(", ")}`)
  .addOption(appsOption())
  .option("--out <dir>", "where the certificates go", "out/certs")
  .action(async (given: string[], o: Options & { out: string }) => {
    const names = given.length ? given : Object.keys(hosts);
    for (const name of names) {
      if (!(name in hosts)) {
        throw new Error(
          `no host '${name}' (have: ${Object.keys(hosts).join(", ")})`,
        );
      }
    }
    const ca = requireCa(appsFile(o));
    const caExpiry = await expiry(ca.cert);
    const rows: string[][] = [];
    for (const name of names) {
      const host = hosts[name];
      const until = host.days
        ? new Date(Date.now() + host.days * day)
        : caExpiry;
      if (until > caExpiry) {
        throw new Error(
          `${name}: ${host.days} days is past the CA's expiry (${left(caExpiry)})`,
        );
      }
      const leaf = await signLeaf(ca, host.sans, until);
      const dir = join(o.out, name);
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      // a private key is for its owner alone, wherever it is
      writePrivate(join(dir, "tls.key"), leaf.key);
      writeFileSync(join(dir, "tls.crt"), leaf.cert);
      writeFileSync(join(dir, "ca.crt"), ca.cert);
      chmodSync(dir, 0o700);
      rows.push([
        name,
        host.sans.join(","),
        left(await expiry(leaf.cert)),
        dir,
      ]);
    }
    align(rows).forEach((line) => console.log(line));
  });

program
  .command("status")
  .description("when the CA expires, and the certificates signed into <out>")
  .addOption(appsOption())
  .option("--out <dir>", "where the certificates were written", "out/certs")
  .action(async (o: Options & { out: string }) => {
    const ca = requireCa(appsFile(o));
    const rows = [["ca", left(await expiry(ca.cert))]];
    for (const name of Object.keys(hosts)) {
      const file = join(o.out, name, "tls.crt");
      rows.push([
        name,
        existsSync(file)
          ? left(await expiry(readFileSync(file, "utf-8")))
          : "not signed (just certs sign)",
      ]);
    }
    align(rows).forEach((line) => console.log(line));
  });

if (import.meta.main) {
  await run(program);
}
