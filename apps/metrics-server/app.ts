import type { AppFunction } from "../../tools/lib/app.ts";
import {
  pod,
  tcp,
  type NetworkFunction,
} from "../../tools/lib/k8s/network-policy.ts";

export const app: AppFunction = async (h) => {
  const ns = h.namespace();

  const chart = await ns.helm(
    "https://kubernetes-sigs.github.io/metrics-server/metrics-server?version=3.14.0",
    {
      values: {
        metrics: { enabled: true },
        serviceMonitor: { enabled: true },
        args: [
          "--kubelet-insecure-tls",
          "--kubelet-preferred-address-types=InternalIP",
        ],
      },
    },
  );

  chart.find("Deployment", "metrics-server").vpa();
};

export const network: NetworkFunction = (n) => {
  const metricsServer = n.subject(
    "metrics-server",
    pod("metrics-server", "metrics-server"),
  );

  metricsServer.to(n.kubeApiServer, tcp(6443)).to(n.nodes, tcp(10250));
  n.controlPlane.to(metricsServer, tcp(10250));
  n.host.to(metricsServer, tcp(10250));
  n.ref("prometheus").to(metricsServer, tcp(10250));
};
