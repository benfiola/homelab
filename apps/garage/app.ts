import type { AppFunction } from "../../tools/lib/app.ts";
import {
  assetsServer,
  pod,
  tcp,
  type NetworkFunction,
} from "../../tools/lib/k8s/network-policy.ts";

export const app: AppFunction = (h) => {
  const ns = h.namespace();

  h.stringSecret("admin-token");
  const secrets = ns.secrets("secrets", ["admin-token"]);

  const security = h.securityContext();

  ns.add({
    apiVersion: "garage.rajsingh.info/v1beta2",
    kind: "GarageCluster",
    metadata: { name: "garage" },
    spec: {
      admin: {
        adminTokenSecretRef: secrets.key("admin-token").secretKeyRef,
      },
      image: "dxflrs/garage:v2.6.0",
      monitoring: { enabled: true },
      replication: {
        factor: 2,
      },
      security: {
        allowInsecureSecretPermissions: true,
      },
      zoneFrom: { nodeLabel: "kubernetes.io/hostname" },
      storage: {
        affinity: {
          podAntiAffinity: {
            requiredDuringSchedulingIgnoredDuringExecution: [
              {
                labelSelector: {
                  matchLabels: { "app.kubernetes.io/name": "garage" },
                },
                topologyKey: "kubernetes.io/hostname",
              },
            ],
          },
          // do not schedule on shiba until crashes are resolved
          nodeAffinity: {
            requiredDuringSchedulingIgnoredDuringExecution: {
              nodeSelectorTerms: [
                {
                  matchExpressions: [
                    {
                      key: "kubernetes.io/hostname",
                      operator: "NotIn",
                      values: ["shiba"],
                    },
                  ],
                },
              ],
            },
          },
        },
        podDisruptionBudget: { enabled: true, maxUnavailable: 1 },
        containerSecurityContext: security.container,
        replicas: 3,
        securityContext: security.pod,
        data: {
          size: "300Gi",
          storageClassName: "standard",
        },
        metadata: {
          size: "10Gi",
          storageClassName: "standard",
        },
      },
    },
  });

  ns.vpa({
    kind: "GarageCluster",
    name: "garage",
    apiVersion: "garage.rajsingh.info/v1beta2",
  });
};

export const network: NetworkFunction = (n) => {
  const assets = n.subject("assets-server", assetsServer("*"));
  const garage = n.subject("garage", pod("garage", "garage"));

  assets.to(garage, tcp(3900));

  garage.to(garage, tcp(3901));
  n.ref("prometheus").to(garage, tcp(3903));
};
