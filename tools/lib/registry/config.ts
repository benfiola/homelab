// the configuration of the zot registry that runs on the NAS (`just registry config`), apart from
// how the container is started

// where the container sees the files this configuration names
const dir = "/etc/zot";

// where each user may push: the path of the repositories, as in `homelab/images`, or several, or `*`
// for every repository
export type Users = Readonly<Record<string, string | readonly string[]>>;

export const everything = "*";

// a path is lowercase names between slashes, like a repository's
const path =
  /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$/;

// the access control: the repositories that a user may push to, for each path
interface Access {
  defaultPolicy: string[];
  anonymousPolicy: string[];
  policies?: { users: string[]; actions: string[] }[];
}

export const accessControl = (users: Users) => {
  const read = { defaultPolicy: ["read"], anonymousPolicy: ["read"] };
  const push = ["read", "create", "update"];
  const paths = new Map<string, string[]>();
  for (const [user, given] of Object.entries(users)) {
    const repos = typeof given === "string" ? [given] : given;
    if (repos.length === 0) {
      throw new Error(`${user} has no repository to push to`);
    }
    for (const repo of new Set(repos)) {
      if (repo !== everything && !path.test(repo)) {
        throw new Error(
          `${user}: '${repo}' is not a repository path (like homelab/images, or ${everything} for all)`,
        );
      }
      paths.set(repo, [...(paths.get(repo) ?? []), user]);
    }
  }
  const all = paths.get(everything) ?? [];
  // who may push to the repositories under a path: those of the path, and of any path that holds it
  const holders = (repo: string) => [
    ...new Set(
      [...paths]
        .filter(([p]) => p === repo || repo.startsWith(`${p}/`))
        .flatMap(([, names]) => names)
        .concat(all),
    ),
  ];
  const repositories: Record<string, Access> = {
    // anyone may pull. the longest pattern that matches a repository is the only one that
    // applies, so what is read from the others is said again where they are narrower, and each names
    // the users of the paths that hold it (a user of `homelab` may push to `homelab/images`)
    "**": {
      ...read,
      ...(all.length > 0 && { policies: [{ users: all, actions: push }] }),
    },
    ...Object.fromEntries(
      [...paths]
        .filter(([repo]) => repo !== everything)
        .map(([repo]) => [
          `${repo}/**`,
          {
            ...read,
            policies: [{ users: holders(repo), actions: push }],
          },
        ]),
    ),
  };
  return { repositories };
};

export interface ConfigOptions {
  // retention only logs what it would remove, unless this is set
  enforceRetention?: boolean;
}

export const zotConfig = (users: Users, o: ConfigOptions = {}) => ({
  distSpecVersion: "1.1.1",
  storage: {
    rootDirectory: "/var/lib/registry",
    gc: true,
    gcDelay: "1h",
    gcInterval: "1h",
    retention: {
      dryRun: !o.enforceRetention,
      delay: "24h",
      policies: [
        {
          repositories: ["**"],
          deleteReferrers: true,
          deleteUntagged: true,
          // a tag is kept if it is one of the last 5 pushed, or was pushed or pulled in the last week
          keepTags: [
            {
              mostRecentlyPushedCount: 5,
              pushedWithin: "168h",
              pulledWithin: "168h",
            },
          ],
        },
      ],
    },
  },
  http: {
    address: "0.0.0.0",
    port: "5000",
    readTimeout: "1h",
    writeTimeout: "1h",
    tls: { cert: `${dir}/tls.crt`, key: `${dir}/tls.key` },
    auth: { htpasswd: { path: `${dir}/htpasswd` } },
    accessControl: accessControl(users),
  },
  log: { level: "info" },
});
