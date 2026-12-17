import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Profile, Node, Talos } from "./config.ts";
import { internalGateways } from "../k8s/gateway.ts";
import {
  hostDocuments,
  machineConfig,
  merge,
  mergeDocuments,
  nodeDocuments,
} from "./machine.ts";

const profile: Profile = {
  name: "hw",
  disks: {
    SYSTEM: { device: "/dev/sda" },
    EPHEMERAL: { device: "/dev/nvme0n1", size: "200GiB" },
    data: { device: "/dev/nvme0n1", size: "1600GiB" },
  },
  image: "installer:v1",
  imageConfig: { filename: "metal.iso", schematic: {} },
};
const node: Node = {
  name: "a",
  hostname: "a.example.com",
  profile: "hw",
  role: "worker",
  interface: "eno1",
  enabled: true,
};
const talos: Talos = {
  cluster: { name: "c", endpoint: "example.com", kubernetes: "1.36.5" },
  nodes: [node],
  profiles: { hw: profile },
  config: {
    all: [{ machine: { kernel: { modules: [{ name: "base" }] } } }],
    role: {
      controlplane: [{ apiVersion: "v1alpha1", kind: "ControlPlaneOnly" }],
      worker: [{ machine: { kernel: { modules: [{ name: "role" }] } } }],
    },
    profile: {
      hw: [{ machine: { kernel: { modules: [{ name: "extra" }] } } }],
      other: [{ apiVersion: "v1alpha1", kind: "OtherOnly" }],
    },
  },
};

describe("nodeDocuments", () => {
  test("asks for dhcp on the node's interface, and names the node", () => {
    const docs = nodeDocuments(node, profile);
    assert.deepEqual(docs[0], {
      apiVersion: "v1alpha1",
      kind: "DHCPv4Config",
      name: "eno1",
    });
    assert.deepEqual(docs[1], {
      apiVersion: "v1alpha1",
      kind: "HostnameConfig",
      auto: "off",
      hostname: "a.example.com",
    });
  });

  test("configures talos' own volumes, and provisions the other disks raw", () => {
    const [, , ephemeral, data] = nodeDocuments(node, profile);
    assert.equal(ephemeral.kind, "VolumeConfig");
    assert.equal(ephemeral.name, "EPHEMERAL");
    assert.equal(data.kind, "RawVolumeConfig");
    assert.equal(data.name, "data");
  });

  test("a volume is the whole size on its disk, and grows into it", () => {
    const [, , ephemeral] = nodeDocuments(node, profile);
    assert.deepEqual(ephemeral.provisioning, {
      diskSelector: { match: "disk.dev_path == '/dev/nvme0n1'" },
      minSize: "200GiB",
      maxSize: "200GiB",
      grow: true,
    });
  });

  test("the disk talos installs to gets no volume", () => {
    assert.ok(!nodeDocuments(node, profile).some((d) => d.name === "SYSTEM"));
  });
});

describe("hostDocuments", () => {
  test("names every internal gateway's hostnames at its address", () => {
    const docs = hostDocuments();
    assert.equal(docs.length, Object.keys(internalGateways).length);
    for (const { ip, hostnames } of Object.values(internalGateways)) {
      assert.deepEqual(
        docs.find((d) => d.name === ip),
        {
          apiVersion: "v1alpha1",
          kind: "StaticHostConfig",
          name: ip,
          hostnames,
        },
      );
    }
  });

  test("every node gets them", () => {
    const docs = machineConfig(talos, node, []);
    assert.ok(docs.some((d) => d.kind === "StaticHostConfig"));
  });
});

describe("machineConfig", () => {
  const generated = [
    {
      version: "v1alpha1",
      machine: { type: "worker", kernel: { modules: [{ name: "gen" }] } },
    },
    { apiVersion: "v1alpha1", kind: "HostnameConfig", auto: "stable" },
  ];

  test("merges what is generated, the configuration of every node, its role's, the profile's, then the node's", () => {
    const docs = machineConfig(talos, node, generated);
    assert.deepEqual(
      docs[0].machine.kernel.modules.map((m: any) => m.name),
      ["gen", "base", "role", "extra"],
    );
    assert.equal(docs[0].machine.type, "worker");
  });

  test("gets only the documents of its own role and profile", () => {
    const docs = machineConfig(talos, node, generated);
    assert.ok(!docs.some((d) => d.kind === "ControlPlaneOnly"));
    assert.ok(!docs.some((d) => d.kind === "OtherOnly"));
    const cp = machineConfig(
      talos,
      { ...node, role: "controlplane" },
      generated,
    );
    assert.ok(cp.some((d) => d.kind === "ControlPlaneOnly"));
  });

  test("a profile without configuration of its own is fine", () => {
    const bare = { ...talos, profiles: { bare: { ...profile, name: "bare" } } };
    const docs = machineConfig(bare, { ...node, profile: "bare" }, generated);
    assert.deepEqual(
      docs[0].machine.kernel.modules.map((m: any) => m.name),
      ["gen", "base", "role"],
    );
  });

  test("what is derived from the node wins over what is generated", () => {
    const docs = machineConfig(talos, node, generated);
    const hostname = docs.find((d) => d.kind === "HostnameConfig")!;
    assert.deepEqual(hostname, {
      apiVersion: "v1alpha1",
      kind: "HostnameConfig",
      auto: "off",
      hostname: "a.example.com",
    });
  });

  test("does not change its inputs", () => {
    const before = JSON.stringify([generated, talos]);
    machineConfig(talos, node, generated);
    assert.equal(JSON.stringify([generated, talos]), before);
  });
});

describe("merge", () => {
  test("merges mappings key by key, later over earlier", () => {
    assert.deepEqual(
      merge({ a: 1, b: { c: 1, d: 2 } }, { b: { c: 3 }, e: 4 }),
      { a: 1, b: { c: 3, d: 2 }, e: 4 },
    );
  });

  test("replaces anything that isn't a mapping or a list", () => {
    assert.equal(merge("a", "b"), "b");
    assert.deepEqual(merge({ a: 1 }, "b"), "b");
    assert.deepEqual(merge([1], { a: 1 }), { a: 1 });
  });

  test("removes a key whose value is `$patch: delete`, unless something comes after it", () => {
    assert.deepEqual(
      merge({ a: 1, b: { c: 1 } }, { b: { $patch: "delete" } }),
      { a: 1 },
    );
    assert.deepEqual(merge({ b: 1 }, { b: { $patch: "delete" } }, { b: 2 }), {
      b: 2,
    });
    assert.deepEqual(merge({ a: 1 }, { b: { $patch: "delete" } }), { a: 1 });
  });

  test("ignores values that are missing", () => {
    assert.deepEqual(merge({ a: 1 }, undefined, { b: 2 }), { a: 1, b: 2 });
    assert.deepEqual(merge({ a: { b: 1 } }, { a: undefined }), { a: { b: 1 } });
  });

  test("is nothing when there is nothing to merge", () => {
    assert.equal(merge(), undefined);
    assert.equal(merge(undefined, undefined), undefined);
  });

  test("merges list entries that share a name, and appends the rest", () => {
    const merged = merge(
      { modules: [{ name: "a", parameters: ["x"] }, { name: "b" }] },
      { modules: [{ name: "a", parameters: ["y"] }, { name: "c" }] },
    );
    assert.deepEqual(merged.modules, [
      { name: "a", parameters: ["x", "y"] },
      { name: "b" },
      { name: "c" },
    ]);
  });

  test("lists of values gain the values they lack, once", () => {
    assert.deepEqual(
      merge({ options: ["rbind", "rw"] }, { options: ["rw", "rshared"] })
        .options,
      ["rbind", "rw", "rshared"],
    );
  });

  test("entries without a name are not the same entry", () => {
    const merged = merge(
      { mounts: [{ source: "/a" }] },
      { mounts: [{ source: "/b" }] },
    );
    assert.deepEqual(merged.mounts, [{ source: "/a" }, { source: "/b" }]);
  });

  test("does not change what it merges", () => {
    const a = { list: [{ name: "x", v: 1 }] };
    merge(a, { list: [{ name: "x", v: 2 }] });
    assert.deepEqual(a, { list: [{ name: "x", v: 1 }] });
  });
});

describe("mergeDocuments", () => {
  const dhcp = (extra = {}) => ({
    apiVersion: "v1alpha1",
    kind: "DHCPv4Config",
    name: "eno1",
    ...extra,
  });

  test("merges documents with the same apiVersion, kind and name", () => {
    const merged = mergeDocuments([dhcp({ a: 1 })], [dhcp({ b: 2 })]);
    assert.deepEqual(merged, [dhcp({ a: 1, b: 2 })]);
  });

  test("a document with `$patch: delete` removes the same document, and is not kept itself", () => {
    const merged = mergeDocuments(
      [dhcp(), dhcp({ name: "eno2" })],
      [dhcp({ $patch: "delete" }), dhcp({ name: "eno3", $patch: "delete" })],
    );
    assert.deepEqual(merged, [dhcp({ name: "eno2" })]);
  });

  test("appends documents that differ in any of the three", () => {
    const merged = mergeDocuments(
      [dhcp()],
      [dhcp({ name: "eno2" })],
      [{ ...dhcp(), kind: "Other" }],
    );
    assert.equal(merged.length, 3);
  });

  test("documents of the legacy format, which have none, are one document", () => {
    const generated = { version: "v1alpha1", machine: { type: "worker" } };
    const merged = mergeDocuments(
      [generated, dhcp()],
      [{ machine: { kubelet: {} }, cluster: { a: 1 } }],
    );
    assert.deepEqual(merged, [
      {
        version: "v1alpha1",
        machine: { type: "worker", kubelet: {} },
        cluster: { a: 1 },
      },
      dhcp(),
    ]);
  });

  test("keeps the order of the first list, then appends", () => {
    const merged = mergeDocuments(
      [dhcp({ name: "a" }), dhcp({ name: "b" })],
      [dhcp({ name: "c" }), dhcp({ name: "a", x: 1 })],
    );
    assert.deepEqual(
      merged.map((d) => d.name),
      ["a", "b", "c"],
    );
  });
});
