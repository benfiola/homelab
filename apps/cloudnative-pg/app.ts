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
  const postgresql = n.subject("postgresql", pod("postgresql", "*"));

  cloudnativePg.to(n.kubeApiServer, tcp(6443));
  cloudnativePg.to(postgresql, tcp(5432, 8000));
  n.controlPlane.to(cloudnativePg, tcp(9443));
  n.host.to(cloudnativePg, tcp(9443));
  n.ref("prometheus").to(cloudnativePg, tcp(8080));

  postgresql.to(n.kubeApiServer, tcp(6443));
  n.host.to(postgresql, tcp(8000));
};
