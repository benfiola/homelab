import type { AppFunction } from "../../tools/lib/app.ts";
import { internalGatewayHostnames } from "../../tools/lib/k8s/gateway.ts";
import {
  gateway,
  pod,
  tcp,
  type NetworkFunction,
} from "../../tools/lib/k8s/network-policy.ts";

export const app: AppFunction = async (h) => {
  const [host] = internalGatewayHostnames("forgejo");
  const database = "forgejo-db";
  const runners = ["runner"];
  const users = ["bot", "renovate"];

  const ns = h.namespace();

  ns.add({
    apiVersion: "postgresql.cnpg.io/v1",
    kind: "Cluster",
    metadata: { name: database },
    spec: {
      instances: 1,
      enablePDB: false,
      imageName: "ghcr.io/cloudnative-pg/postgresql:19.0-standard-trixie",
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
  const secrets = ns.templatedSecrets("secrets", {
    username: "forgejo-admin",
    password: h.secretRef("admin-password"),
    "encryption-key": h.secretRef("encryption-key"),
  });

  const runnerSecret = (runner: string) => `${runner}-secret`;
  const runnerSecretNames = runners.map((runner) => {
    const secret = runnerSecret(runner);
    h.stringSecret(secret, { length: 20, encoding: "hex" });
    return secret;
  });
  const runnerSecrets = ns.secrets("runner-secrets", runnerSecretNames);

  const userSecret = (user: string) => `${user}-password`;
  const userSecretNames = users.map((user) => {
    const secret = userSecret(user);
    h.stringSecret(secret);
    return secret;
  });
  const userSecrets = ns.secrets("user-secrets", userSecretNames);

  const security = h.securityContext({ uid: 1000, gid: 1000 });

  const artifactVolumes = [
    // package registry store.  can attach retention policies.
    { name: "packages", path: "/data/packages", size: "50Gi" },
    // workflow artifact space. can expire.
    {
      name: "actions-artifacts",
      path: "/data/actions_artifacts",
      size: "20Gi",
    },
    // content attached to releases. no retention policy or expiry.
    { name: "attachments", path: "/data/attachments", size: "5Gi" },
  ].map((volume) => ({
    ...volume,
    pvc: ns.pvc(volume.name, { size: volume.size, storageClass: "replicated" }),
  }));

  const databaseSecret = `${database}-app`;
  const dbEnv = (name: string, key: string) => ({
    name: `FORGEJO__database__${name}`,
    valueFrom: { secretKeyRef: { name: databaseSecret, key } },
  });

  const runnerSecretsPath = "/runner-secrets";
  const userSecretsPath = "/user-secrets";
  const scripts = ns.configMap("forgejo-scripts", h.files("sync.sh"));

  const serverImage = "code.forgejo.org/forgejo/forgejo:17.0.3";
  const serverRootlessImage = `${serverImage}-rootless`;

  const chart = await ns.helm(
    "oci://code.forgejo.org/forgejo-helm/forgejo?version=17.3.4",
    {
      values: {
        image: {
          registry: "",
          ...h.helmImage(serverImage),
        },
        extraContainers: [
          {
            name: "sync",
            image: serverRootlessImage,
            command: ["sh", "/scripts/sync.sh"],
            env: [
              {
                name: "RUNNERS",
                value: runners
                  .map(
                    (runner) =>
                      `${runner}:${runnerSecretsPath}/${runnerSecret(runner)}`,
                  )
                  .join("\n"),
              },
              {
                name: "USERS",
                value: users
                  .map(
                    (user) =>
                      `${user}:${user}@${host}:${userSecretsPath}/${userSecret(user)}`,
                  )
                  .join("\n"),
              },
              { name: "GITEA_APP_INI", value: "/data/gitea/conf/app.ini" },
              { name: "GITEA_CUSTOM", value: "/data/gitea" },
              { name: "GITEA_WORK_DIR", value: "/data" },
            ],
            resources: { requests: { cpu: "10m", memory: "64Mi" } },
            securityContext: security.container,
            volumeMounts: [
              { name: "data", mountPath: "/data" },
              { name: "temp", mountPath: "/tmp" },
              { name: "runner-secrets", mountPath: runnerSecretsPath },
              { name: "user-secrets", mountPath: userSecretsPath },
              { name: "scripts", mountPath: "/scripts" },
            ],
          },
        ],
        extraVolumes: [
          {
            name: "runner-secrets",
            secret: { secretName: runnerSecrets.name },
          },
          { name: "user-secrets", secret: { secretName: userSecrets.name } },
          { name: "scripts", configMap: { name: scripts.metadata.name } },
          ...artifactVolumes.map(({ name, pvc }) => ({
            name,
            persistentVolumeClaim: { claimName: pvc.name },
          })),
        ],
        extraContainerVolumeMounts: artifactVolumes.map(({ name, path }) => ({
          name,
          mountPath: path,
        })),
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
            service: { DISABLE_REGISTRATION: true, ENABLE_NOTIFY_MAIL: true },
            session: { PROVIDER: "db" },
          },
        },
      },
    },
  );

  chart.find("Deployment", "forgejo").vpa();

  const internal = ns.internalGateway();

  const http = chart.find("Service", "forgejo-http");
  ns.httpRoute(internal, host).match(http, 3000, { timeout: "0s" });
  ns.httpRoute("personal", host).match(http, 3000, { timeout: "0s" });

  ns.tcpRoute(internal, host, 22, chart.find("Service", "forgejo-ssh"), 22);
  ns.tcpRoute("personal", host, 22, chart.find("Service", "forgejo-ssh"), 22);
};

export const network: NetworkFunction = (n) => {
  const forgejo = n.subject("forgejo", pod("forgejo", "forgejo"));
  const internal = n.subject(
    "gateway-forgejo",
    gateway({ name: "forgejo", namespace: "forgejo" }),
  );

  internal.to(forgejo, tcp(2222, 3000));
  n.nodes.to(internal, tcp(10443));

  forgejo.to(n.ref("postgresql"), tcp(5432));
  forgejo.to(n.ref("postfix"), tcp(587));
  n.host.to(forgejo, tcp(3000));
  n.ref("gateway-personal").to(forgejo, tcp(3000, 2222));
};
