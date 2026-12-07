import type { AppFunction } from "../../tools/lib/app.ts";
import {
  udp,
  type NetworkFunction,
} from "../../tools/lib/k8s/network-policy.ts";

export const app: AppFunction = (h) => {
  const ns = h.namespace({ privileged: true });

  const workload = ns
    .deployment(h.app, {
      hostNetwork: true,
      nodeSelector: { "kubernetes.io/hostname": "samoyed" },
    })
    .addContainer(h.app, {
      image: "alpine/socat:1.8.1.3",
      args: ["-u", "UDP-RECV:6666,reuseaddr", "STDOUT"],
    });

  ns.vpa(workload);
};

export const network: NetworkFunction = (n) => {
  n.nodes.to(n.controlPlane, udp(6666));
};
