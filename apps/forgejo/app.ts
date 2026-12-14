import type { AppFunction } from "../../tools/lib/app.ts";
import {
  pod,
  tcp,
  type NetworkFunction,
} from "../../tools/lib/k8s/network-policy.ts";

const host = "git.fiola.dev";
const database = "forgejo-db";
const databaseSecret = `${database}-app`;

export const app: AppFunction = async (h) => {
  const ns = h.namespace();

  const image = "ghcr.io/cloudnative-pg/postgresql:19.0-standard-trixie";
  ns.add({
    apiVersion: "postgresql.cnpg.io/v1",
    kind: "Cluster",
    metadata: { name: database },
    spec: {
      instances: 1,
      enablePDB: false,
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
  // the shared secret a runner registers with: 40 hex characters, which forgejo derives the
  // runner's identity from. 20 characters, as hex doubles them
  h.stringSecret("runner-secret", { length: 20, encoding: "hex" });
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
          ...h.helmImage("code.forgejo.org/forgejo/forgejo:17.0.3"),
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
            admin: { DEFAULT_EMAIL_NOTIFICATIONS: "enabled" },
            database: { DB_TYPE: "postgres", SSL_MODE: "require" },
            mailer: {
              ENABLED: true,
              PROTOCOL: "smtp+starttls",
              SMTP_ADDR: "postfix-mail-headless.postfix.svc",
              SMTP_PORT: 587,
              FROM: "forgejo@cluster.fiola.dev",
              FORCE_TRUST_SERVER_CERT: true,
            },
            queue: { TYPE: "level" },
            server: {
              DOMAIN: host,
              ROOT_URL: `https://${host}/`,
            },
            service: { DISABLE_REGISTRATION: true },
            session: { PROVIDER: "db" },
          },
        },
      },
    },
  );

  chart.find("Deployment", "forgejo").vpa();

  ns.httpRoute("personal", host).match(
    chart.find("Service", "forgejo-http"),
    3000,
    { timeout: "0s" },
  );
  ns.tcpRoute("personal", host, 22, chart.find("Service", "forgejo-ssh"), 22);
};

export const network: NetworkFunction = (n) => {
  const forgejo = n.subject("forgejo", pod("forgejo", "forgejo"));

  forgejo.to(n.ref("postgresql"), tcp(5432));
  forgejo.to(n.ref("postfix"), tcp(587));
  n.host.to(forgejo, tcp(3000));
  n.ref("gateway-personal").to(forgejo, tcp(3000, 2222));
};
