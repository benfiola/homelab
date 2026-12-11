import type { AppFunction } from "../../tools/lib/app.ts";
import {
  pod,
  tcp,
  type NetworkFunction,
} from "../../tools/lib/k8s/network-policy.ts";

const database = "forgejo-db";
const databaseSecret = `${database}-app`;

export const app: AppFunction = async (h) => {
  const ns = h.namespace();

  const image = "ghcr.io/cloudnative-pg/postgresql:18.7-standard-trixie";
  ns.add({
    apiVersion: "postgresql.cnpg.io/v1",
    kind: "Cluster",
    metadata: { name: database },
    spec: {
      instances: 1,
      imageName: image,
      bootstrap: { initdb: { database: "forgejo", owner: "forgejo" } },
      storage: { size: "1Gi", storageClass: "replicated" },
      resources: {
        requests: { cpu: "100m", memory: "256Mi" },
        limits: { memory: "512Mi" },
      },
    },
  });

  ns.vpa(
    {
      apiVersion: "postgresql.cnpg.io/v1",
      kind: "Cluster",
      name: database,
    },
    { advisory: true },
  );

  h.stringSecret("admin-password");
  h.stringSecret("encryption-key");
  const secrets = ns.templatedSecrets("secrets", {
    username: "forgejo-admin",
    password: h.secretRef("admin-password"),
    "encryption-key": h.secretRef("encryption-key"),
  });

  const security = h.securityContext({ uid: 1000, gid: 1000 });

  const dbEnv = (name: string, key: string) => ({
    name: `FORGEJO__database__${name}`,
    valueFrom: { secretKeyRef: { name: databaseSecret, key } },
  });

  const chart = await ns.helm(
    "oci://code.forgejo.org/forgejo-helm/forgejo?version=17.3.4",
    {
      values: {
        image: {
          registry: "",
          ...h.helmImage("code.forgejo.org/forgejo/forgejo:15.0.13"),
        },
        containerSecurityContext: security.container,
        podSecurityContext: security.pod,
        persistence: {
          annotations: {},
          size: "10Gi",
          storageClass: "replicated",
        },
        test: { enabled: false },
        gitea: {
          admin: { existingSecret: secrets.name, email: "admin@fiola.dev" },
          additionalConfigFromEnvs: [
            dbEnv("HOST", "host"),
            dbEnv("NAME", "dbname"),
            dbEnv("USER", "username"),
            dbEnv("PASSWD", "password"),
            {
              name: "FORGEJO__SECURITY__SECRET_KEY",
              valueFrom: secrets.key("encryption-key"),
            },
          ],
          config: {
            cache: { ADAPTER: "memory" },
            database: { DB_TYPE: "postgres", SSL_MODE: "require" },
            queue: { TYPE: "level" },
            server: {
              DOMAIN: "localhost",
              ROOT_URL: "http://localhost:3000/",
            },
            service: { DISABLE_REGISTRATION: true },
            session: { PROVIDER: "db" },
          },
        },
      },
    },
  );

  chart.find("Deployment", "forgejo").vpa();
};

export const network: NetworkFunction = (n) => {
  const forgejo = n.subject("forgejo", pod("forgejo", "forgejo"));

  // the database pods are cloudnative-pg's: it allows them the api, and its operator and the probes
  forgejo.to(n.ref("postgresql"), tcp(5432));
  // the probes, and port-forwarding
  n.host.to(forgejo, tcp(3000));
};
