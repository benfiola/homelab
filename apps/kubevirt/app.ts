import type { AppFunction } from "../../tools/lib/app.ts";
import {
  component,
  tcp,
  type NetworkFunction,
} from "../../tools/lib/k8s/network-policy.ts";

const managed = [
  ["Deployment", "virt-api"],
  ["Deployment", "virt-controller"],
  ["DaemonSet", "virt-handler"],
];

export const app: AppFunction = async (h) => {
  const ns = h.namespace({ external: true });

  const bundle = await ns.manifest(
    "https://github.com/kubevirt/kubevirt/releases/download/v1.10.0/kubevirt-operator.yaml",
  );

  ns.add({
    apiVersion: "kubevirt.io/v1",
    kind: "KubeVirt",
    metadata: { name: "kubevirt" },
    spec: {
      infra: { nodePlacement: {} },
      customizeComponents: {
        patches: managed.map(([resourceType, resourceName]) => ({
          resourceType,
          resourceName,
          type: "strategic",
          patch: JSON.stringify({
            spec: {
              template: {
                metadata: {
                  labels: { "app.kubernetes.io/component": resourceName },
                },
              },
            },
          }),
        })),
      },
    },
  });

  bundle.find("Deployment", "virt-operator").vpa();

  h.postRender((e) => {
    const operator = e.find({ kind: "Deployment", name: "virt-operator" });
    operator.spec.template.metadata.labels["app.kubernetes.io/component"] =
      "virt-operator";
    delete operator.spec.template.spec.affinity.nodeAffinity;
  });
};

export const network: NetworkFunction = (n) => {
  const api = n.subject("virt-api", component("virt-api", "kubevirt"));
  const controller = n.subject(
    "virt-controller",
    component("virt-controller", "kubevirt"),
  );
  const handler = n.subject(
    "virt-handler",
    component("virt-handler", "kubevirt"),
  );
  const operator = n.subject(
    "virt-operator",
    component("virt-operator", "kubevirt"),
  );

  api.to(n.kubeApiServer, tcp(6443));
  api.to(handler, tcp(8186, 8443));
  api.to(controller, tcp(8443));
  api.to(operator, tcp(8443));
  api.to(api, tcp(8443));
  n.controlPlane.to(api, tcp(8443));
  n.ref("prometheus").to(api, tcp(8443));

  controller.to(n.kubeApiServer, tcp(6443));
  n.ref("prometheus").to(controller, tcp(8443));

  handler.to(n.kubeApiServer, tcp(6443));
  n.ref("prometheus").to(handler, tcp(8443));

  operator.to(n.kubeApiServer, tcp(6443));
  n.controlPlane.to(operator, tcp(8444));
  n.ref("prometheus").to(operator, tcp(8443));
};
