// the external hosts that get a certificate from the homelab CA (`just certs sign`). a name is the
// directory the certificate is written to: for a device of the network, its name, which is where the
// network configuration reads it from (`just network render`)

// how long a certificate is good for, by default. macOS refuses a TLS server certificate that lasts
// more than 825 days, even from a CA that was added by hand: safari and go (docker, helm) on a mac
// use its verifier. so the leaves are the shortest-lived part of this: only the CA lasts to 2037
export const defaultDays = 800;
export const maxDays = 825;

export interface Host {
  // the names it answers to: the first is also its common name. dns names and IP addresses
  sans: string[];
  // how long the certificate is good for (at most 825 days). default: 800 days
  days?: number;
}

export const hosts: Record<string, Host> = {
  "bedroom-2.ap": { sans: ["bedroom-2.ap.fiola.dev"] },
  "living-room.ap": { sans: ["living-room.ap.fiola.dev"] },
  "office.ap": { sans: ["office.ap.fiola.dev"] },
  router: { sans: ["router.fiola.dev"] },
  nas: { sans: ["nas.fiola.dev"] },
  registry: { sans: ["registry.fiola.dev"] },
};
