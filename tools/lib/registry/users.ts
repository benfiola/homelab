// the users that may push images to the registry (`just registry token`), and where each may push:
// the repositories under a path, so `homelab/images` is registry.fiola.dev:9500/homelab/images/<name>.
// anyone may pull. a user is a login, and is lowercase
export const users: Record<string, string> = {
  "homelab-images": "homelab",
  "gamekube-gamkeube": "gamekube",
};
