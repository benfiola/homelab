// pod labels that put pods in a group a network policy can select (see `labelled`). cilium builds
// identities from a short list of labels: it admits every label under this prefix (see `labelPattern`),
// so a group needs no change to cilium. the name is in the key, so a pod can be in more than one group
const labelPrefix = "label.fiola.dev/";

// a plain name: it becomes part of a label key
export const checkLabelName = (name: string): string => {
  if (!/^[a-z0-9]([a-z0-9._-]{0,61}[a-z0-9])?$/.test(name)) {
    throw new Error(`label '${name}' is not a plain lowercase name`);
  }
  return name;
};

// the pod label that puts a pod in the group `name`
export const podLabel = (name: string): Record<string, string> => ({
  [`${labelPrefix}${checkLabelName(name)}`]: "true",
});

// the label filter entry of cilium that admits them
export const labelPattern = labelPrefix.replace(/\./g, "\\.");
