import type { AppFunction } from "../../tools/lib/app.ts";
import {
  dashboard,
  dashboardConfigMaps,
  prometheusRules,
} from "../../tools/lib/k8s/monitoring.ts";
import {
  component,
  dns,
  tcp,
  udp,
  type NetworkFunction,
} from "../../tools/lib/k8s/network-policy.ts";

export const app: AppFunction = async (h) => {
  const ns = h.namespace();

  const chart = await ns.helm(
    "oci://quay.io/jetstack/charts/cert-manager?version=v1.21.3",
    {
      values: {
        config: {
          apiVersion: "controller.config.cert-manager.io/v1alpha1",
          kind: "ControllerConfiguration",
          featureGates: { ListenerSets: true },
          gatewayAPI: { enabled: true, enableListenerSet: true },
        },
        crds: { enabled: true, keep: false },
        prometheus: { servicemonitor: { enabled: true } },
      },
    },
  );

  ns.add({
    apiVersion: "cert-manager.io/v1",
    kind: "ClusterIssuer",
    metadata: {
      name: "letsencrypt",
    },
    spec: {
      acme: {
        email: "benfiola@protonmail.com",
        privateKeySecretRef: {
          name: "acme-identity",
        },
        server: "https://acme-v02.api.letsencrypt.org/directory",
        solvers: [
          {
            dns01: {
              cloudflare: {
                apiTokenSecretRef: {
                  key: "cloudflare-api-token",
                  name: "secrets",
                },
              },
            },
          },
        ],
      },
    },
  });

  ns.add({
    apiVersion: "cert-manager.io/v1",
    kind: "ClusterIssuer",
    metadata: {
      name: "self-signed",
    },
    spec: {
      selfSigned: {},
    },
  });

  // the CA made by `just certs ca`
  ns.add({
    apiVersion: "cert-manager.io/v1",
    kind: "ClusterIssuer",
    metadata: {
      name: "homelab-ca",
    },
    spec: {
      ca: { secretName: "homelab-ca" },
    },
  });

  ns.secrets("secrets", ["cloudflare-api-token"]);
  ns.secrets("homelab-ca", [
    { key: "crt", from: "ca", as: "tls.crt" },
    { key: "key", from: "ca", as: "tls.key" },
  ]);

  const mixin = await ns.jsonnet("main.jsonnet");
  ns.add(
    ...prometheusRules("alert", mixin.alerts),
    ...dashboardConfigMaps(h.app, mixin.dashboards),
  );

  h.postRender((e) => {
    dashboard(e, "dashboard--cert-manager-overview-json", (d) => {
      for (const kind of ["limits", "requests"]) {
        d.replace(
          `kube_pod_container_resource_${kind}_cpu_cores{`,
          `kube_pod_container_resource_${kind}{resource=\\"cpu\\", `,
        ).replace(
          `kube_pod_container_resource_${kind}_memory_bytes{`,
          `kube_pod_container_resource_${kind}{resource=\\"memory\\", `,
        );
      }
    });
  });

  chart.find("Deployment", "cert-manager").vpa();

  chart.find("Deployment", "cert-manager-cainjector").vpa();

  chart.find("Deployment", "cert-manager-webhook").vpa();
};

export const network: NetworkFunction = (n) => {
  const cainjector = n.subject(
    "cert-manager-cainjector",
    component("cainjector", "cert-manager"),
  );
  const controller = n.subject(
    "cert-manager-controller",
    component("controller", "cert-manager"),
  );
  const startupapicheck = n.subject(
    "cert-manager-startupapicheck",
    component("startupapicheck", "cert-manager"),
  );
  const webhook = n.subject(
    "cert-manager-webhook",
    component("webhook", "cert-manager"),
  );

  cainjector.to(n.kubeApiServer, tcp(6443));
  n.ref("prometheus").to(cainjector, tcp(9402));

  controller
    .to(n.kubeApiServer, tcp(6443))
    .to(dns("api.cloudflare.com"), tcp(443))
    .to(dns("*.ns.cloudflare.com"), udp(53))
    .to(dns("*.api.letsencrypt.org"), tcp(443));
  n.host.to(controller, tcp(9403));
  n.ref("prometheus").to(controller, tcp(9402));

  startupapicheck.to(n.kubeApiServer, tcp(6443));

  webhook.to(n.kubeApiServer, tcp(6443));
  n.controlPlane.to(webhook, tcp(10250));
  n.host.to(webhook, tcp(6080));
  n.ref("prometheus").to(webhook, tcp(9402));
};
