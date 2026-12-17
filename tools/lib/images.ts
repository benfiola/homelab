// images shared by several apps (h.images), each written as a quoted "registry/name:tag" so
// renovate finds it like any other
export const images = {
  toolbox: "ghcr.io/benfiola/homelab-images/toolbox:1.2.7",
} as const;

// an image as the repository and tag values that charts take. it is written whole, as
// h.helmImage("repo/name:tag"), so renovate finds it like any other.
export const helmImage = (ref: string): { repository: string; tag: string } => {
  const colon = ref.lastIndexOf(":");
  if (colon < ref.lastIndexOf("/") || ref.includes("@")) {
    throw new Error(`${ref}: expected 'repo/name:tag'`);
  }
  return { repository: ref.slice(0, colon), tag: ref.slice(colon + 1) };
};
