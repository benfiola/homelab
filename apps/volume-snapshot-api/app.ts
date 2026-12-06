import type { AppFunction } from "../../tools/lib/app.ts";

export const app: AppFunction = async (h) => {
  const ns = h.namespace();

  await ns.kustomize(
    "github.com/kubernetes-csi/external-snapshotter/client/config/crd?ref=v8.7.0",
  );
};
