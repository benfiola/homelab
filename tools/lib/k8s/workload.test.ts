import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { probes, securityContext, vpa, Workload } from "./workload.ts";

describe("volumes", () => {
  const volumes = (v: Record<string, any>) =>
    new Workload("Deployment", "x", { volumes: v }).objects()[0].spec.template
      .spec.volumes;

  test("a config map or secret takes the mode it is given", () => {
    assert.deepEqual(
      volumes({
        cfg: { configMap: "cm", defaultMode: 0o400 },
        sec: { secret: "s", defaultMode: 0 },
      }).map((v: any) => (v.configMap ?? v.secret).defaultMode),
      [0o400, 0],
    );
  });

  test("and has none otherwise", () => {
    const [cfg, sec] = volumes({
      cfg: { configMap: "cm" },
      sec: { secret: "s" },
    });
    assert.equal("defaultMode" in cfg.configMap, false);
    assert.equal("defaultMode" in sec.secret, false);
  });
});

describe("securityContext", () => {
  test("is restricted by default: non-root, no escalation, no capabilities", () => {
    const { pod, container } = securityContext();
    assert.equal(container.allowPrivilegeEscalation, false);
    assert.deepEqual(container.capabilities, { drop: ["ALL"], add: [] });
    assert.equal(container.runAsNonRoot, true);
    assert.equal(pod.runAsNonRoot, true);
    assert.deepEqual(pod.seccompProfile, { type: "RuntimeDefault" });
  });

  test("runs as root only when asked to run as uid 0", () => {
    assert.equal(securityContext({ uid: 0 }).container.runAsNonRoot, false);
    assert.equal(securityContext({ uid: 1000 }).container.runAsNonRoot, true);
  });

  test("adds only the capabilities it is given, and the group it is given", () => {
    const { pod, container } = securityContext({ caps: ["NET_ADMIN"], gid: 7 });
    assert.deepEqual(container.capabilities.add, ["NET_ADMIN"]);
    assert.equal(pod.fsGroup, 7);
    assert.equal(container.runAsGroup, 7);
  });
});

describe("Workload", () => {
  const claim = { pvc: { size: "1Gi", storageClass: "fast" } };

  test("a deployment has a replica unless told otherwise, and the others have no replicas", () => {
    assert.equal(new Workload("Deployment", "x").objects()[0].spec.replicas, 1);
    assert.equal(
      new Workload("Deployment", "x", { replicas: 3 }).objects()[0].spec
        .replicas,
      3,
    );
    for (const kind of ["StatefulSet", "DaemonSet"] as const) {
      assert.equal(
        "replicas" in new Workload(kind, "x").objects()[0].spec,
        false,
      );
    }
  });

  test("a stateful set's pvc with a size is a claim template, not a volume", () => {
    const spec = new Workload("StatefulSet", "x", {
      volumes: { data: claim },
    }).objects()[0].spec;
    assert.deepEqual(spec.volumeClaimTemplates, [
      {
        metadata: { name: "data" },
        spec: {
          accessModes: ["ReadWriteOnce"],
          resources: { requests: { storage: "1Gi" } },
          storageClassName: "fast",
        },
      },
    ]);
    assert.deepEqual(spec.template.spec.volumes, []);
  });

  test("a workload without claims has no claim templates", () => {
    const spec = new Workload("StatefulSet", "x").objects()[0].spec;
    assert.equal("volumeClaimTemplates" in spec, false);
  });

  test("only a stateful set can have a claim template", () => {
    for (const kind of ["Deployment", "DaemonSet"] as const) {
      assert.throws(
        () => new Workload(kind, "x", { volumes: { data: claim } }),
        /does not support PVC templates \(data\)/,
      );
    }
    assert.throws(
      () => new Workload("Deployment", "x").addVolume("data", claim),
      /addVolume does not support PVC templates/,
    );
  });

  test("a pod template is annotated for stateful sets and daemon sets only", () => {
    const annotations = { a: "b" };
    const annotated = (kind: "Deployment" | "StatefulSet" | "DaemonSet") =>
      new Workload(kind, "x", { podAnnotations: annotations }).objects()[0].spec
        .template.metadata.annotations;
    assert.deepEqual(annotated("StatefulSet"), annotations);
    assert.deepEqual(annotated("DaemonSet"), annotations);
    assert.equal(annotated("Deployment"), undefined);
  });

  test("a service port is a number, or one of the forms that name a protocol or target", () => {
    const ports = new Workload("Deployment", "x").service({
      plain: 80,
      udp: [53, "UDP"],
      target: [80, 8080],
      full: [80, 8080, "UDP"],
      only: { targetPort: 9000 },
      both: { port: 90, targetPort: 9000, protocol: "UDP" },
    }).spec.ports;
    assert.deepEqual(ports, [
      { name: "plain", port: 80, protocol: "TCP" },
      { name: "udp", port: 53, protocol: "UDP" },
      { name: "target", port: 80, targetPort: 8080, protocol: "TCP" },
      { name: "full", port: 80, targetPort: 8080, protocol: "UDP" },
      { name: "only", port: 9000, protocol: "TCP" },
      { name: "both", port: 90, targetPort: 9000, protocol: "UDP" },
    ]);
  });
});

describe("vpa", () => {
  test("targets a workload, which is in apps/v1", () => {
    const v = vpa({ kind: "StatefulSet", name: "db" });
    assert.deepEqual(v.spec.targetRef, {
      apiVersion: "apps/v1",
      kind: "StatefulSet",
      name: "db",
    });
    assert.equal(v.metadata.name, "db");
    assert.equal(v.spec.updatePolicy.updateMode, "InPlaceOrRecreate");
  });

  test("targets anything else by the apiVersion it is given", () => {
    const v = vpa({
      kind: "Rollout",
      name: "r",
      apiVersion: "argoproj.io/v1alpha1",
    });
    assert.equal(v.spec.targetRef.apiVersion, "argoproj.io/v1alpha1");
  });

  test("only recommends, when advisory", () => {
    assert.equal(
      vpa({ kind: "Deployment", name: "d" }, { advisory: true }).spec
        .updatePolicy.updateMode,
      "Off",
    );
  });

  test("has no namespace of its own: it gets one the same way everything else does", () => {
    assert.equal(
      "namespace" in vpa({ kind: "Deployment", name: "d" }).metadata,
      false,
    );
  });
});

describe("probes", () => {
  const web = { http: { path: "/health", port: 8080 } };

  test("one check serves readiness, liveness and startup", () => {
    const p = probes(web);
    assert.deepEqual(p.readiness, { ...web, timeoutSeconds: 5 });
    assert.deepEqual(p.liveness, {
      ...web,
      timeoutSeconds: 5,
      failureThreshold: 6,
    });
    assert.deepEqual(p.startup, {
      ...web,
      periodSeconds: 10,
      failureThreshold: 18,
    });
  });

  test("readiness and startup can check something other than liveness", () => {
    const ready = { http: { path: "/ready", port: 8080 } };
    const p = probes(web, { ready });
    assert.equal(p.liveness?.http?.path, "/health");
    assert.equal(p.readiness?.http?.path, "/ready");
    assert.equal(p.startup?.http?.path, "/ready");
  });

  test("startup is given in seconds", () => {
    assert.equal(probes(web, { startup: 600 }).startup?.failureThreshold, 60);
    assert.equal(probes(web, { startup: 95 }).startup?.failureThreshold, 10);
  });

  test("startup can be left out", () => {
    assert.equal(probes(web, { startup: false }).startup, undefined);
  });

  test("a workload renders the probes on its container", () => {
    const container = new Workload("Deployment", "x")
      .addContainer("x", { image: "i", ...probes({ tcp: { port: 1 } }) })
      .objects()[0].spec.template.spec.containers[0];
    assert.deepEqual(container.livenessProbe.tcpSocket, { port: 1 });
    assert.deepEqual(container.readinessProbe.tcpSocket, { port: 1 });
    assert.deepEqual(container.startupProbe.tcpSocket, { port: 1 });
  });
});

describe("volumeMounts", () => {
  const mounts = (volumeMounts: Record<string, any>) =>
    new Workload("Deployment", "x", {
      volumes: { a: { configMap: "a" }, b: { configMap: "b" } },
    })
      .addContainer("c", { image: "i", volumeMounts })
      .objects()[0]
      .spec.template.spec.containers[0].volumeMounts.map((m: any) => [
        m.name,
        m.mountPath,
        m.subPath,
      ]);

  test("a path mounts all of the volume", () => {
    assert.deepEqual(mounts({ a: "/a" }), [["a", "/a", undefined]]);
  });

  test("paths each mount a path in the volume, or all of it with ./", () => {
    assert.deepEqual(
      mounts({
        a: { "/a": "./", "/a-again": "./" },
        b: { "/one": "./one", "/two": "./two/deeper/" },
      }),
      [
        ["a", "/a", undefined],
        ["a", "/a-again", undefined],
        ["b", "/one", "one"],
        ["b", "/two", "two/deeper"],
      ],
    );
  });

  test("a mount path must be absolute", () => {
    assert.throws(
      () => mounts({ a: "a" }),
      /container c, volume a: .*'a' must be absolute/,
    );
    assert.throws(() => mounts({ a: { a: "./" } }), /must be absolute/);
  });

  test("a path in the volume must start with ./, and says how to write it", () => {
    assert.throws(() => mounts({ a: { "/a": "one" } }), /written '\.\/one'/);
    assert.throws(() => mounts({ a: { "/a": "/one" } }), /written '\.\/one'/);
    assert.throws(
      () => mounts({ a: { "/a": "" } }),
      /must be a path in the volume/,
    );
  });

  test("a path in the volume stays within it", () => {
    for (const source of ["./..", "./one/../..", "./one//two", "././one"]) {
      assert.throws(
        () => mounts({ a: { "/a": source } }),
        /within the volume/,
        source,
      );
    }
  });
});

describe("claimName", () => {
  const claim = { pvc: { size: "1Gi", storageClass: "s" } };

  test("a claim template's PVC is named for the volume and the workload", () => {
    const workload = new Workload("StatefulSet", "web", {
      volumes: { config: claim },
    });
    assert.equal(workload.claimName("config"), "config-web-0");
  });

  test("a pod volume's PVC is the claim it names, declared up front or added later", () => {
    const workload = new Workload("Deployment", "web", {
      volumes: { data: { pvc: { name: "shared" } } },
    }).addVolume("more", { pvc: { name: "other" } });
    assert.equal(workload.claimName("data"), "shared");
    assert.equal(workload.claimName("more"), "other");
  });

  test("is read from an adopted object too", () => {
    const workload = new Workload("StatefulSet", "db", {}, undefined, {
      kind: "StatefulSet",
      metadata: { name: "db" },
      spec: {
        template: { spec: { volumes: [] } },
        volumeClaimTemplates: [{ metadata: { name: "data" } }],
      },
    });
    assert.equal(workload.claimName("data"), "data-db-0");
  });

  test("refuses a claim template of more than one replica", () => {
    const workload = new Workload("StatefulSet", "db", {}, undefined, {
      kind: "StatefulSet",
      metadata: { name: "db" },
      spec: {
        replicas: 3,
        template: { spec: {} },
        volumeClaimTemplates: [{ metadata: { name: "data" } }],
      },
    });
    assert.throws(() => workload.claimName("data"), /3 PVCs/);
  });

  test("refuses a volume that is missing or not a PVC", () => {
    const workload = new Workload("Deployment", "web", {
      volumes: { scratch: { ephemeral: { size: "1Gi" } } },
    });
    assert.throws(() => workload.claimName("missing"), /There is no volume/);
    assert.throws(() => workload.claimName("scratch"), /not a PVC/);
  });
});

describe("podUser", () => {
  test("is the user and group the pods run as", () => {
    assert.deepEqual(
      new Workload("Deployment", "web", {
        securityContext: { uid: 0, gid: 0, caps: ["CHOWN"] },
      }).podUser,
      { uid: 0, gid: 0 },
    );
    assert.deepEqual(new Workload("Deployment", "web").podUser, {
      uid: 65534,
      gid: 65534,
    });
  });

  test("is unknown when the pod spec doesn't say both", () => {
    const adopted = (securityContext?: Record<string, any>) =>
      new Workload("Deployment", "web", {}, undefined, {
        kind: "Deployment",
        metadata: { name: "web" },
        spec: { template: { spec: { securityContext } } },
      }).podUser;
    assert.equal(adopted(), undefined);
    assert.equal(adopted({ runAsUser: 1000 }), undefined);
  });
});

describe("adopting an object", () => {
  const found = (): Record<string, any> => ({
    apiVersion: "apps/v1",
    kind: "Deployment",
    metadata: { name: "chart" },
    spec: { template: { spec: { containers: [{ name: "app" }] } } },
  });
  const adopt = (obj: Record<string, any>) =>
    new Workload("Deployment", "chart", {}, undefined, obj);

  test("leaves it as it was found", () => {
    const obj = found();
    adopt(obj).vpa();
    assert.deepEqual(obj, found());
  });

  test("makes the lists it adds to", () => {
    const obj = found();
    adopt(obj)
      .addVolume("extra", { memory: {} })
      .addInitContainer("init", { image: "i" });
    assert.equal(obj.spec.template.spec.volumes.length, 1);
    assert.equal(obj.spec.template.spec.initContainers.length, 1);
    assert.equal(obj.spec.template.spec.containers.length, 1);
  });
});

describe("CronJob", () => {
  const job = (opts: Record<string, any> = {}) =>
    new Workload("CronJob", "nightly", { schedule: "0 3 * * *", ...opts });
  const spec = (workload: Workload) => workload.objects()[0].spec;
  const podSpec = (workload: Workload) =>
    spec(workload).jobTemplate.spec.template.spec;

  test("runs on a schedule, and skips a run while the last is going", () => {
    const [obj] = job().objects();
    assert.equal(obj.apiVersion, "batch/v1");
    assert.equal(obj.kind, "CronJob");
    assert.equal(obj.spec.schedule, "0 3 * * *");
    assert.equal(obj.spec.concurrencyPolicy, "Forbid");
  });

  test("needs a schedule", () => {
    assert.throws(
      () => new Workload("CronJob", "nightly"),
      /CronJob nightly needs a schedule/,
    );
  });

  test("takes a deadline and retries, and sets neither otherwise", () => {
    const limits = spec(job({ deadline: 900, retries: 2 })).jobTemplate.spec;
    assert.equal(limits.activeDeadlineSeconds, 900);
    assert.equal(limits.backoffLimit, 2);
    const none = spec(job()).jobTemplate.spec;
    assert.equal("activeDeadlineSeconds" in none, false);
    assert.equal("backoffLimit" in none, false);
  });

  test("its pods are labelled for the job, and are not restarted", () => {
    const template = spec(job()).jobTemplate.spec.template;
    assert.deepEqual(template.metadata.labels, {
      "app.kubernetes.io/name": "nightly",
    });
    assert.equal(template.spec.restartPolicy, "Never");
  });

  test("its containers and volumes are in the job template", () => {
    const workload = job({ volumes: { data: { pvc: { name: "claim" } } } })
      .addVolume("scratch", { memory: {} })
      .addContainer("run", { image: "i", volumeMounts: { data: "/data" } });
    const pod = podSpec(workload);
    assert.deepEqual(
      pod.volumes.map((v: any) => v.name),
      ["data", "scratch"],
    );
    assert.equal(pod.containers[0].volumeMounts[0].mountPath, "/data");
    assert.equal(pod.containers[0].securityContext.runAsNonRoot, true);
  });

  test("its PVC and pod user are read from the job template", () => {
    const workload = job({
      securityContext: { uid: 1000, gid: 0 },
      volumes: { data: { pvc: { name: "claim" } } },
    });
    assert.equal(workload.claimName("data"), "claim");
    assert.deepEqual(workload.podUser, { uid: 1000, gid: 0 });
  });

  test("has no pods to point a service, a monitor or an autoscaler at", () => {
    const workload = job();
    assert.throws(() => workload.service({ http: 80 }), /has no pods/);
    assert.throws(() => workload.podMonitor("http"), /has no pods/);
    assert.throws(() => workload.vpa(), /has no pods/);
  });

  test("one found in a chart gets what is added to it in its job template", () => {
    const obj: Record<string, any> = {
      apiVersion: "batch/v1",
      kind: "CronJob",
      metadata: { name: "chart" },
      spec: {
        jobTemplate: { spec: { template: { spec: { containers: [] } } } },
      },
    };
    new Workload("CronJob", "chart", {}, undefined, obj)
      .addVolume("extra", { memory: {} })
      .addInitContainer("init", { image: "i" });
    const pod = obj.spec.jobTemplate.spec.template.spec;
    assert.equal(pod.volumes.length, 1);
    assert.equal(pod.initContainers.length, 1);
  });
});
