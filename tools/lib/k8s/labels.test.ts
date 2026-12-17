import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { labelPattern, podLabel } from "./labels.ts";
import { labelled, PolicyRegistry, tcp, dns, host } from "./network-policy.ts";

describe("pod labels", () => {
  test("a group is a label of its own, so that a pod can be in several", () => {
    assert.deepEqual(podLabel("assets-sync"), {
      "label.fiola.dev/assets-sync": "true",
    });
    assert.notDeepEqual(podLabel("a"), podLabel("b"));
  });

  test("the cilium filter entry admits the key of every group", () => {
    const key = Object.keys(podLabel("anything"))[0];
    assert.ok(new RegExp(`^${labelPattern}`).test(key));
    assert.ok(!new RegExp(`^${labelPattern}`).test("fiola.dev/other"));
  });

  test("a name that can't be part of a key is an error", () => {
    for (const name of ["", "A", "a/b", "-a", "a b"]) {
      assert.throws(() => podLabel(name), /not a plain lowercase name/);
    }
  });
});

describe("labelled", () => {
  test("selects the pods of a namespace in the group, or of any", () => {
    const registry = new PolicyRegistry();
    const infra = registry.network("infra");
    infra.subject("host", host());
    infra
      .subject("syncers", labelled("assets-sync", "*"))
      .to(dns("*.example.com"), tcp(443));
    infra
      .subject("local-syncers", labelled("assets-sync", "web"))
      .to(dns("*.example.com"), tcp(443));
    const policies = Object.fromEntries(
      registry.objects().map((p) => [p.metadata.name, p]),
    );
    assert.deepEqual(policies["syncers"].spec.endpointSelector, {
      matchLabels: { "k8s:label.fiola.dev/assets-sync": "true" },
    });
    assert.deepEqual(policies["local-syncers"].spec.endpointSelector, {
      matchLabels: {
        "k8s:io.kubernetes.pod.namespace": "web",
        "k8s:label.fiola.dev/assets-sync": "true",
      },
    });
  });
});
