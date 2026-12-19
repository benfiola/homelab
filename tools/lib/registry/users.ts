// the users that may push images to the registry (`just registry token`), and where each may push:
// the repositories under a path, so `homelab/images` is registry.fiola.dev:9500/homelab/images/<name>.
// a user may have several paths, in a list, or "*" for every repository: for a token of your own, add a user with it for as long as it is needed.
// removing the user, and putting `just registry config` on the NAS, takes its push access; delete its
// line from the htpasswd file there to take the token. anyone may pull. a user is a login, and is
// lowercase
export const users: Record<string, string | string[]> = {
  "homelab-images": "homelab",
  "gamekube-gamkeube": "gamekube",
  bfiola: "homelab",
};
