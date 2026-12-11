import type { AppFunction } from "../../tools/lib/app.ts";
import {
  pod,
  tcp,
  type NetworkFunction,
} from "../../tools/lib/k8s/network-policy.ts";

export const app: AppFunction = async (h) => {
  const ns = h.namespace();

  const chart = await ns.helm(
    "https://cloudnative-pg.github.io/charts/cloudnative-pg?version=0.30.0",
    {
      values: {
        monitoring: {
          grafanaDashboard: {
            create: true,
            annotations: { grafana_folder: h.app },
          },
          podMonitorEnabled: true,
        },
      },
    },
  );

  chart.find("Deployment", "cloudnative-pg").vpa();
};

export const network: NetworkFunction = (n) => {
  const cloudnativePg = n.subject(
    "cloudnative-pg",
    pod("cloudnative-pg", "cloudnative-pg"),
  );
  // the pods of every database cluster, in any namespace: cloudnative-pg labels them all alike
  const postgresql = n.subject("postgresql", pod("postgresql", "*"));

  cloudnativePg.to(n.kubeApiServer, tcp(6443));
  // the operator asks each instance manager for its status (8000), and connects to postgres itself (5432)
  cloudnativePg.to(postgresql, tcp(5432, 8000));
  // webhooks, and the probes
  n.controlPlane.to(cloudnativePg, tcp(9443));
  n.host.to(cloudnativePg, tcp(9443));
  n.ref("prometheus").to(cloudnativePg, tcp(8080));

  // an instance manager reads and writes its cluster through the api, and the node probes it
  postgresql.to(n.kubeApiServer, tcp(6443));
  n.host.to(postgresql, tcp(8000));
};
