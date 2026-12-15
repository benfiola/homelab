import type { AppFunction } from "../../tools/lib/app.ts";

export const app: AppFunction = (h) => {
  const ns = h.namespace();

  ns.add({
    apiVersion: "node.k8s.io/v1",
    kind: "RuntimeClass",
    metadata: { name: "kata" },
    handler: "kata",
    overhead: { podFixed: { cpu: "250m", memory: "256Mi" } },
  });
};
