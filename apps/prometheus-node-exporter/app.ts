import type { AppFunction } from "../../tools/lib/app.ts";
import {
  dashboardConfigMaps,
  prometheusRules,
} from "../../tools/lib/k8s/monitoring.ts";

export const app: AppFunction = async (h) => {
  const ns = h.namespace({ privileged: true });

  const chart = await ns.helm(
    "https://prometheus-community.github.io/helm-charts/prometheus-node-exporter?version=6.0.0",
    {
      values: {
        prometheus: {
          monitor: {
            enabled: true,
            relabelings: [
              // the kubernetes mixin selects node exporter by this job name
              { targetLabel: "job", replacement: "node-exporter" },
              // name nodes by hostname, not by ip and port
              {
                sourceLabels: ["__meta_kubernetes_pod_node_name"],
                targetLabel: "instance",
              },
            ],
          },
        },
        tolerations: [{ operator: "Exists" }],
      },
    },
  );

  const mixin = await ns.jsonnet("main.jsonnet");
  ns.add(
    ...prometheusRules("rule", mixin.rules),
    ...prometheusRules("alert", mixin.alerts),
    ...dashboardConfigMaps(h.app, mixin.dashboards),
  );

  chart.find("DaemonSet", "prometheus-node-exporter").vpa();
};
