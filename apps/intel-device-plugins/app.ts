import type { AppFunction } from "../../tools/lib/app.ts";

export const app: AppFunction = async (h) => {
  const ns = h.namespace({
    name: "intel-device-plugins-operator",
    external: true,
  });

  // the operator configures the plugin's DaemonSet for its own version: keep both charts on the same release
  await ns.helm(
    "https://intel.github.io/helm-charts/intel-device-plugins-gpu?version=0.37.3",
    {
      release: "intel-device-plugins",
      values: { name: "gpu-device-plugin", sharedDevNum: 127 },
    },
  );
};
