// the external hosts that get a certificate from the homelab CA (`just certs sign`): what is
// installed on them by hand. a name is the directory the certificate is written to
export interface Host {
  // the names it answers to: the first is also its common name. dns names and IP addresses
  sans: string[];
  // how long the certificate is good for. default: as long as the CA is
  days?: number;
}

export const hosts: Record<string, Host> = {
  "ap-bedroom-2": { sans: ["bedroom-2.ap.fiola.dev"] },
  "ap-living-room": { sans: ["living-room.ap.fiola.dev"] },
  "ap-office": { sans: ["office.ap.fiola.dev"] },
  router: { sans: ["router.fiola.dev"] },
  "switch-cluster": { sans: ["cluster.switch.fiola.dev"] },
  "switch-core": { sans: ["core.switch.fiola.dev"] },
  nas: { sans: ["nas.fiola.dev", "registry.fiola.dev"] },
};
