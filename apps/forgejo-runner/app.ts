import type { AppFunction } from "../../tools/lib/app.ts";
import {
  cidrs,
  pod,
  tcp,
  type NetworkFunction,
} from "../../tools/lib/k8s/network-policy.ts";

export const app: AppFunction = (h) => {
  const runners = ["runner"];
  const forgejoHost = "git.fiola.dev";
  const capacity = 4;
  const nixVolume = "nix";
  const server = `https://${forgejoHost}/`;
  const runnerContainer = { image: "data.forgejo.org/forgejo/runner:13.3.0" };
  const dindContainer = { image: "docker.io/docker:29.10.2-dind" };
  const paths = {
    secrets: "/runner-secrets",
    data: "/data",
    cache: "/cache",
    dockerDevice: "/dev/docker-disk",
  };

  const ns = h.namespace({ privileged: true });

  const runnerSecret = (runner: string) => `${runner}-secret`;
  const secrets = ns.secrets(
    "runner-secrets",
    runners.map((runner) => ({ key: runnerSecret(runner), from: "forgejo" })),
  );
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
        image: runnerContainer.image,
        cmd: ["sh", "/scripts/runner.sh"],
        env: {
          SECRET_FILE: `${paths.secrets}/${runnerSecret(runner)}`,
          SERVER_URL: server,
          CONFIG_FILE: `${paths.data}/config.yml`,
          CACHE_DIR: paths.cache,
          CAPACITY: String(capacity),
          NIX_VOLUME: nixVolume,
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
        image: dindContainer.image,
        cmd: ["sh", "/scripts/docker.sh"],
        env: { DEVICE: paths.dockerDevice, DOCKER_TLS_CERTDIR: "/certs" },
        resources: {
          requests: { cpu: "2", memory: "4Gi" },
          limits: { cpu: "6", memory: "16Gi" },
        },
        securityContext: { uid: 0, gid: 0, privileged: true },
        volumeMounts: { certs: "/certs", scripts: "/scripts" },
        volumeDevices: { docker: paths.dockerDevice },
      });
  }
};

export const network: NetworkFunction = (n) => {
  const runner = n.subject("forgejo-runner", pod("runner", "forgejo-runner"));

  runner.to(n.ref("gateway-forgejo"), tcp(10022, 10443));
  runner.to(cidrs("0.0.0.0/0"), tcp(80, 443));
};
