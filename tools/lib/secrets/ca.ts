import { existsSync } from "node:fs";
import { Option } from "commander";
import { parse, stringify } from "yaml";
import type { KeyPair } from "../certs/openssl.ts";
import { readSecret, secretPath } from "./local.ts";

// the `ca` secrets file: the homelab CA's certificate (`crt`) and key (`key`). it is a secret of its
// own, as the cluster (cert-manager's `homelab-ca` issuer) and the machines that sign with it both
// read it

export const caOption = () =>
  new Option(
    "--ca <file>",
    "the CA secrets, a yaml file (default: ~/.homelab/ca.yaml)",
  ).env("CA_SECRETS");

export interface CaOptions {
  ca?: string;
}

export const caFile = (o: CaOptions) => o.ca ?? secretPath("ca");

// the CA in a file, or none if there is nothing in it (or no file)
export const readCa = (file: string): KeyPair | undefined => {
  if (!existsSync(file)) {
    return undefined;
  }
  const text = readSecret(file);
  if (text.trim() === "") {
    return undefined;
  }
  const doc = parse(text) as { crt?: unknown; key?: unknown } | null;
  if (typeof doc?.crt !== "string" || typeof doc?.key !== "string") {
    throw new Error(`${file} needs both a crt and a key`);
  }
  return { cert: doc.crt, key: doc.key };
};

export const caText = (ca: KeyPair) =>
  stringify({ crt: ca.cert, key: ca.key }, { blockQuote: "literal" });
