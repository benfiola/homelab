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
import { align, run } from "./lib/cli.ts";
import { defaultDays, hosts, maxDays } from "./lib/certs/hosts.ts";
import {
  createCa,
  expiry,
  signLeaf,
  type KeyPair,
} from "./lib/certs/openssl.ts";
import {
  caFile,
  caOption,
  caText,
  readCa,
  type CaOptions as Options,
} from "./lib/secrets/ca.ts";
import { writePrivate } from "./lib/secrets/local.ts";

// the homelab CA: the one root that this machine's devices trust. its key and certificate are the
// `ca` secret (`~/.homelab/ca.yaml`), which the cluster reads too (cert-manager's `homelab-ca`
// issuer)

const day = 24 * 60 * 60 * 1000;

const requireCa = (file: string): KeyPair => {
  const ca = readCa(file);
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
    `make the CA, in the ca secrets: push them after (just secrets push ca)`,
  )
  .addOption(caOption())
  .action(async (o: Options) => {
    const file = caFile(o);
    if (readCa(file)) {
      throw new Error(
        `${file} has a CA already. replacing it means trusting a new root on every device: empty the file first, if that's what you want`,
      );
    }
    const ca = await createCa();
    writePrivate(file, caText(ca));
    console.log(`wrote the CA to ${file}`);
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
  .addOption(caOption())
  .action((o: Options) => {
    process.stdout.write(requireCa(caFile(o)).cert);
  });

program
  .command("sign")
  .description(
    "sign a certificate for each host (or those named), into <out>/<host>: tls.crt, tls.key and ca.crt, replacing what is there",
  )
  .argument("[host...]", `default: ${Object.keys(hosts).join(", ")}`)
  .addOption(caOption())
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
    const ca = requireCa(caFile(o));
    const caExpiry = await expiry(ca.cert);
    const rows: string[][] = [];
    for (const name of names) {
      const host = hosts[name];
      const days = host.days ?? defaultDays;
      if (days > maxDays) {
        throw new Error(
          `${name}: ${days} days is more than macOS accepts of a certificate (${maxDays})`,
        );
      }
      // the default stops at the CA's expiry; a number of days asked for may not pass it
      const wanted = new Date(Date.now() + days * day);
      if (host.days !== undefined && wanted > caExpiry) {
        throw new Error(
          `${name}: ${host.days} days is past the CA's expiry (${left(caExpiry)})`,
        );
      }
      const until = wanted < caExpiry ? wanted : caExpiry;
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
  .addOption(caOption())
  .option("--out <dir>", "where the certificates were written", "out/certs")
  .action(async (o: Options & { out: string }) => {
    const ca = requireCa(caFile(o));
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
