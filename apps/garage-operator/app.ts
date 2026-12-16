import type { AppFunction } from "../../tools/lib/app.ts";
import {
  pod,
  tcp,
  type NetworkFunction,
} from "../../tools/lib/k8s/network-policy.ts";

export const app: AppFunction = async (h) => {
  const ns = h.namespace();

  const chart = await ns.helm(
    "oci://ghcr.io/rajsinghtech/charts/garage-operator?version=0.9.10",
    {
      values: {
        grafanaDashboard: {
          enabled: true,
          annotations: { grafana_folder: h.app },
        },
        prometheusRules: { enabled: true },
        resources: null,
        serviceMonitor: { enabled: true },
      },
    },
  );

  chart.find("Deployment", "garage-operator").vpa();
};

export const network: NetworkFunction = (n) => {
  const garageOperator = n.subject(
    "garage-operator",
    pod("garage-operator", "garage-operator"),
  );

  garageOperator.to(n.kubeApiServer, tcp(6443)).to(n.ref("garage"), tcp(3903));
  n.controlPlane.to(garageOperator, tcp(9443));
  n.host.to(garageOperator, tcp(8081));
  n.ref("prometheus").to(garageOperator, tcp(8443));
};
