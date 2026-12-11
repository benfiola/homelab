import type { AppFunction } from "../../tools/lib/app.ts";
import {
  pod,
  tcp,
  type NetworkFunction,
} from "../../tools/lib/k8s/network-policy.ts";

const talosApiPort = 50000;

export const app: AppFunction = (h) => {
  const ns = h.namespace();

  const snapshots = ns.pvc("snapshots", {
    size: "1Gi",
    storageClass: "replicated",
  });

  ns.add({
    apiVersion: "talos.dev/v1alpha1",
    kind: "ServiceAccount",
    metadata: { name: "talos" },
    spec: { roles: ["os:etcd:backup"] },
  });

  ns.cronJob("etcd-snapshot", {
    schedule: "30 11 * * *",
    deadline: 900,
    retries: 2,
    nodeSelector: { "node-role.kubernetes.io/control-plane": "" },
    volumes: {
      snapshots: { pvc: snapshots },
      talos: { secret: "talos" },
    },
  })
    .addContainer("snapshot", {
      image: "ghcr.io/siderolabs/talosctl:v1.14.7",
      args: [
        "--nodes",
        "$(NODE_IP)",
        "etcd",
        "snapshot",
        "/snapshots/etcd.snapshot",
      ],
      env: { NODE_IP: { fieldRef: { fieldPath: "status.hostIP" } } },
      volumeMounts: {
        snapshots: "/snapshots",
        talos: "/var/run/secrets/talos.dev",
      },
    })
    .volumeBackup("snapshots");
};

export const network: NetworkFunction = (n) => {
  const snapshot = n.subject(
    "etcd-snapshot",
    pod("etcd-snapshot", "etcd-backup"),
  );

  snapshot.to(n.controlPlane, tcp(talosApiPort));
};
