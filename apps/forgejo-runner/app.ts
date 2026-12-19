import type { AppFunction } from "../../tools/lib/app.ts";
import { internalGatewayHostnames } from "../../tools/lib/k8s/gateway.ts";
import {
  cidrs,
  pod,
  tcp,
  type NetworkFunction,
} from "../../tools/lib/k8s/network-policy.ts";

export const app: AppFunction = (h) => {
  const runners = ["runner"];
  const [forgejoHost] = internalGatewayHostnames("forgejo");
  const capacity = 4;
  const nixVolume = "nix";
  const server = `https://${forgejoHost}/`;
  const paths = {
    secrets: "/runner-secrets",
    data: "/data",
    cache: "/cache",
    dockerDevice: "/dev/docker-disk",
    ca: "/ca",
    registry: "/certs/registry",
  };
  const registry = "registry.fiola.dev";

  const ns = h.namespace({ privileged: true });

  const runnerSecret = (runner: string) => `${runner}-secret`;
  const secrets = ns.secrets(
    "runner-secrets",
    runners.map((runner) => ({ key: runnerSecret(runner), from: "forgejo" })),
  );
  const ca = ns.secrets("homelab-ca", [
    { key: "crt", from: "ca", as: "ca.crt" },
  ]);
  const scripts = ns.configMap(
    "runner-scripts",
    h.files("setup.sh", "runner.sh", "docker.sh"),
  );

  for (const runner of runners) {
    ns.statefulSet(runner, {
      runtimeClassName: "kata",
      hostAliases: [h.internalHost("forgejo", forgejoHost)],
      securityContext: { uid: 1000, gid: 1000 },
      volumes: {
        docker: { ephemeral: { size: "200Gi", block: true } },
        cache: { pvc: { size: "20Gi", storageClass: "replicated" } },
        certs: { memory: {} },
        data: { memory: {} },
        secrets: { secret: secrets.name },
        ca: { secret: ca.name },
        scripts: {
          configMap: scripts.metadata.name,
          defaultMode: 0o555,
        },
      },
    })
      .addInitContainer("setup", {
        image: h.images.toolbox,
        cmd: ["sh", "/scripts/setup.sh"],
        env: { DEVICE: paths.dockerDevice },
        resources: { requests: { cpu: "10m", memory: "32Mi" } },
        securityContext: { uid: 0, gid: 0 },
        volumeMounts: { scripts: "/scripts" },
        volumeDevices: { docker: paths.dockerDevice },
      })
      .addContainer("runner", {
        image: "data.forgejo.org/forgejo/runner:13.3.0",
        cmd: ["sh", "/scripts/runner.sh"],
        env: {
          SECRET_FILE: `${paths.secrets}/${runnerSecret(runner)}`,
          SERVER_URL: server,
          CONFIG_FILE: `${paths.data}/config.yml`,
          CACHE_DIR: paths.cache,
          JOB_IMAGE: "ghcr.io/benfiola/homelab-images/runner:1.0.2",
          CAPACITY: String(capacity),
          NIX_VOLUME: nixVolume,
          SHARED_DIR: paths.registry,
          DOCKER_HOST: "tcp://localhost:2376",
          DOCKER_TLS_VERIFY: "1",
          DOCKER_CERT_PATH: "/certs/client",
        },
        resources: {
          requests: { cpu: "100m", memory: "128Mi" },
          limits: { cpu: "1", memory: "1Gi" },
        },
        volumeMounts: {
          cache: paths.cache,
          certs: "/certs",
          data: paths.data,
          secrets: paths.secrets,
          scripts: "/scripts",
        },
      })
      .addContainer("docker", {
        image: "docker.io/docker:29.10.2-dind",
        cmd: ["sh", "/scripts/docker.sh"],
        env: {
          DEVICE: paths.dockerDevice,
          DOCKER_TLS_CERTDIR: "/certs",
          CA_FILE: `${paths.ca}/ca.crt`,
          REGISTRY: registry,
          SHARED_DIR: paths.registry,
        },
        resources: {
          requests: { cpu: "2", memory: "4Gi" },
          limits: { cpu: "6", memory: "16Gi" },
        },
        securityContext: { uid: 0, gid: 0, privileged: true },
        volumeMounts: { ca: paths.ca, certs: "/certs", scripts: "/scripts" },
        volumeDevices: { docker: paths.dockerDevice },
      });
  }
};

export const network: NetworkFunction = (n) => {
  const runner = n.subject("forgejo-runner", pod("runner", "forgejo-runner"));

  runner.to(n.ref("gateway-forgejo"), tcp(10022, 10443));
  runner.to(cidrs("0.0.0.0/0"), tcp(80, 443));
};
