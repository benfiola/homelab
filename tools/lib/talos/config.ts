import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "../schema.ts";
import { parseDocuments, readYaml } from "../yaml.ts";

type Obj = Record<string, any>;

export interface Cluster {
  name: string;
  // where the api server and the nodes are found: nodes are <name>.<endpoint>
  endpoint: string;
  kubernetes: string;
}

export interface Disk {
  device: string;
  size?: string;
}

// a kind of machine: how its disks are used, and the image it installs
export interface Profile {
  name: string;
  disks: Record<string, Disk>;
  // the installer image nodes of this profile install and upgrade to
  image: string;
  // what the image factory builds that image from
  imageConfig: { filename: string; schematic: Obj };
}

export const roles = ["controlplane", "worker"] as const;
export type Role = (typeof roles)[number];

// machine configuration documents, by the nodes they apply to (see loadTalos)
export interface Config {
  all: Obj[];
  role: Record<Role, Obj[]>;
  profile: Record<string, Obj[]>;
}

export interface Node {
  name: string;
  hostname: string;
  profile: string;
  role: Role;
  // the network interface that gets an address by dhcp
  interface: string;
  enabled: boolean;
}

export interface Talos {
  cluster: Cluster;
  nodes: Node[];
  profiles: Record<string, Profile>;
  config: Config;
}

const cluster = z.strictObject({
  name: z.string().min(1),
  endpoint: z.string().min(1),
  // a yaml number (1.36) isn't a version, but it is easy to write one
  kubernetes: z.union([z.string(), z.number()]).transform(String),
});

const profile = z
  .strictObject({
    disks: z.record(
      z.string(),
      z.strictObject({ device: z.string(), size: z.string().optional() }),
    ),
    image: z.string().min(1),
    imageConfig: z.strictObject({
      filename: z.string().min(1),
      schematic: z.record(z.string(), z.any()).default({}),
    }),
  })
  .refine((p) => p.disks.SYSTEM?.device, {
    path: ["disks", "SYSTEM", "device"],
    message: "required: the disk talos installs to",
  });

const nodes = z.strictObject({
  nodes: z
    .array(
      z.strictObject({
        name: z.string().min(1),
        profile: z.string().min(1),
        role: z.enum(roles),
        interface: z.string().min(1),
        enabled: z.boolean().default(true),
      }),
    )
    .min(1),
});

const yamlFiles = (dir: string) =>
  readdirSync(dir)
    .filter((name) => /\.ya?ml$/.test(name))
    .sort();

// the machine configuration documents in config/, by the nodes they apply to. anything else there is
// an error, not something to skip
const loadConfig = (
  dir: string,
  profiles: string[],
): Config => {
  // in name order, so that documents merge in the order their files sort
  const children = (path: string) =>
    existsSync(path)
      ? readdirSync(path, { withFileTypes: true }).sort((a, b) =>
          a.name.localeCompare(b.name),
        )
      : [];
  const documents = (path: string) =>
    children(path).flatMap((entry) => {
      if (!entry.isFile() || !/\.ya?ml$/.test(entry.name)) {
        throw new Error(
          `${join(path, entry.name)}: only .yaml files of machine configuration documents go here`,
        );
      }
      return parseDocuments(readFileSync(join(path, entry.name), "utf-8"));
    });
  const named = (path: string, allowed: readonly string[], what: string) => {
    const found: Record<string, Obj[]> = {};
    for (const entry of children(path)) {
      if (!entry.isDirectory() || !allowed.includes(entry.name)) {
        throw new Error(
          `${join(path, entry.name)}: not a ${what} (have: ${allowed.join(", ")})`,
        );
      }
      found[entry.name] = documents(join(path, entry.name));
    }
    return found;
  };
  for (const entry of children(dir)) {
    if (!entry.isDirectory() || !["all", "role", "profile"].includes(entry.name)) {
      throw new Error(
        `${join(dir, entry.name)}: config/ has only all/, role/<role>/ and profile/<profile>/`,
      );
    }
  }
  const role = named(join(dir, "role"), roles, "role");
  return {
    all: documents(join(dir, "all")),
    role: { controlplane: role.controlplane ?? [], worker: role.worker ?? [] },
    profile: named(join(dir, "profile"), profiles, "profile"),
  };
};

// the talos configuration in a directory:
//   cluster.yaml             name, endpoint, kubernetes version
//   nodes.yaml               the nodes: their role and profile
//   profiles/<profile>.yaml  a kind of machine: its disks and installer image
//   config/                  machine configuration documents, merged over what talos generates in
//                            this order (see machineConfig):
//     all/                     1. every node's
//     role/<role>/             2. those of the nodes of a role (controlplane, worker)
//     profile/<profile>/       3. those of the nodes of a profile
export const loadTalos = (dir: string): Talos => {
  const cluster_ = readYaml(join(dir, "cluster.yaml"), cluster);

  const profiles: Record<string, Profile> = {};
  for (const file of yamlFiles(join(dir, "profiles"))) {
    const name = file.replace(/\.ya?ml$/, "");
    const { imageConfig, ...rest } = readYaml(
      join(dir, "profiles", file),
      profile,
    );
    profiles[name] = { name, ...rest, imageConfig };
  }

  const nodesPath = join(dir, "nodes.yaml");
  const nodes_ = readYaml(nodesPath, nodes).nodes.map((n): Node => {
    if (!profiles[n.profile]) {
      throw new Error(
        `${nodesPath}: ${n.name}: no profile '${n.profile}' (have: ${Object.keys(profiles).join(", ")})`,
      );
    }
    return { ...n, hostname: `${n.name}.${cluster_.endpoint}` };
  });
  const names = nodes_.map((n) => n.name);
  if (new Set(names).size !== names.length) {
    throw new Error(`${nodesPath}: node names must be unique`);
  }

  const config = loadConfig(join(dir, "config"), Object.keys(profiles));

  return { cluster: cluster_, nodes: nodes_, profiles, config };
};
