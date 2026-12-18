import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { capture } from "../exec.ts";

// the homelab CA: one root, trusted by the devices, that signs everything that needs trusting (see
// `just certs`). nothing rotates it, so it lasts as long as it can: to the end of 2037, as devices
// that certificates are installed on can have 32-bit time, which ends in January 2038
export const notAfter = new Date("2037-12-31T23:59:59Z");

// what the CA may sign, whatever it is asked: a certificate for any other name is rejected by
// clients. these can't be changed without a new CA
export const permittedDomains = ["fiola.dev", "cluster.local"];

export const commonName = "Homelab CA";

export interface KeyPair {
  // PEM
  cert: string;
  key: string;
}

// a date as openssl writes one (GeneralizedTime)
const stamp = (date: Date) =>
  date
    .toISOString()
    .replace(/\.\d+Z$/, "Z")
    .replace(/[-:T]/g, "");

// runs `use` in a private directory that is gone afterwards: keys are written to files here, for
// openssl to read
const inTempDir = async <T>(use: (dir: string) => Promise<T>): Promise<T> => {
  const dir = mkdtempSync(join(tmpdir(), "homelab-certs-"));
  try {
    return await use(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const openssl = (args: string[], context: string) =>
  capture("openssl", args, { context });

const caConfig = `[req]
distinguished_name = dn
prompt = no
[dn]
CN = ${commonName}
[ca]
basicConstraints = critical, CA:true, pathlen:0
keyUsage = critical, keyCertSign, cRLSign
subjectKeyIdentifier = hash
nameConstraints = critical, ${permittedDomains.map((d) => `permitted;DNS:${d}`).join(", ")}
`;

const leafExtensions = (
  sans: string[],
) => `basicConstraints = critical, CA:false
keyUsage = critical, digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid
subjectAltName = ${sans.map((s) => `${isIP(s) ? "IP" : "DNS"}:${s}`).join(", ")}
`;

// makes the CA: a key and a certificate that expires at `notAfter`
export const createCa = ({ bits = 4096 } = {}): Promise<KeyPair> =>
  inTempDir(async (dir) => {
    const file = (name: string) => join(dir, name);
    writeFileSync(file("ca.cnf"), caConfig);
    await openssl(
      [
        "req",
        "-x509",
        "-newkey",
        `rsa:${bits}`,
        "-nodes",
        "-keyout",
        file("ca.key"),
        "-out",
        file("ca.crt"),
        "-config",
        file("ca.cnf"),
        "-extensions",
        "ca",
        "-sha256",
        "-not_after",
        stamp(notAfter),
      ],
      "creating the CA",
    );
    return {
      cert: readFileSync(file("ca.crt"), "utf-8"),
      key: readFileSync(file("ca.key"), "utf-8"),
    };
  });

export interface Leaf extends KeyPair {}

// a certificate for `sans` signed by the CA, good until `until`. it is checked against the CA
// before it is returned: a name the CA may not sign is refused here, not by a device
export const signLeaf = (
  ca: KeyPair,
  sans: string[],
  until: Date,
  { bits = 2048 } = {},
): Promise<Leaf> => {
  if (sans.length === 0) {
    throw new Error("a certificate needs at least one name");
  }
  return inTempDir(async (dir) => {
    const file = (name: string) => join(dir, name);
    writeFileSync(file("ca.crt"), ca.cert);
    writeFileSync(file("ca.key"), ca.key, { mode: 0o600 });
    writeFileSync(file("leaf.cnf"), leafExtensions(sans));
    await openssl(
      [
        "req",
        "-new",
        "-newkey",
        `rsa:${bits}`,
        "-nodes",
        "-keyout",
        file("leaf.key"),
        "-out",
        file("leaf.csr"),
        "-subj",
        `/CN=${sans[0]}`,
      ],
      `creating a key for ${sans[0]}`,
    );
    await openssl(
      [
        "x509",
        "-req",
        "-in",
        file("leaf.csr"),
        "-CA",
        file("ca.crt"),
        "-CAkey",
        file("ca.key"),
        "-CAcreateserial",
        "-CAserial",
        file("ca.srl"),
        "-extfile",
        file("leaf.cnf"),
        "-sha256",
        "-not_after",
        stamp(until),
        "-out",
        file("leaf.crt"),
      ],
      `signing ${sans[0]}`,
    );
    await openssl(
      ["verify", "-CAfile", file("ca.crt"), file("leaf.crt")],
      `${sans.join(", ")} would not be accepted`,
    );
    return {
      cert: readFileSync(file("leaf.crt"), "utf-8"),
      key: readFileSync(file("leaf.key"), "utf-8"),
    };
  });
};

// when a certificate (PEM) expires
export const expiry = (cert: string): Promise<Date> =>
  inTempDir(async (dir) => {
    const file = join(dir, "cert.crt");
    writeFileSync(file, cert);
    const out = await openssl(
      ["x509", "-noout", "-enddate", "-in", file],
      "reading a certificate",
    );
    const date = new Date(out.trim().replace(/^notAfter=/, ""));
    if (Number.isNaN(date.getTime())) {
      throw new Error(`can't read the expiry of a certificate: ${out.trim()}`);
    }
    return date;
  });
