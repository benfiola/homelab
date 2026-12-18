import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  checkGatewayAddresses,
  GrpcRoute,
  HttpRoute,
  gatewayPolicy,
  internalGateway,
  internalGatewayIp,
  internalGatewayLabel,
  internalGatewayRange,
  internalGateways,
  tcpRoute,
  udpRoute,
} from "./gateway.ts";

describe("GrpcRoute", () => {
  const rules = (...matches: Parameters<GrpcRoute["match"]>[2][]) => {
    const route = new GrpcRoute("family", "grpc.example.test");
    route.match({ kind: "Service", name: "svc" }, 50051, ...matches);
    return route.objects().find((o) => o.kind === "GRPCRoute")!.spec.rules;
  };

  test("without a match, sends everything to the service", () => {
    const [rule] = rules();
    assert.equal("matches" in rule, false);
    assert.deepEqual(rule.backendRefs, [
      { kind: "Service", name: "svc", port: 50051 },
    ]);
  });

  test("a rule per match, each matching on its service or method", () => {
    assert.deepEqual(
      rules({ service: "a.B" }, { method: "Get", type: "Exact" }).map(
        (r: any) => r.matches[0].method,
      ),
      [{ service: "a.B" }, { method: "Get", type: "Exact" }],
    );
  });

  test("a match that names neither is no match", () => {
    const [rule] = rules({ type: "Exact" });
    assert.equal("matches" in rule, false);
  });
});

describe("HttpRoute", () => {
  const objects = (...matches: Parameters<HttpRoute["match"]>[2][]) =>
    new HttpRoute("family", "app.example.test")
      .match({ kind: "Service", name: "svc" }, 80, ...matches)
      .objects();

  test("is served over https, with a certificate for the hostname", () => {
    const [listeners] = objects();
    const [listener] = listeners.spec.listeners;
    assert.equal(listener.protocol, "HTTPS");
    assert.equal(listener.port, 443);
    assert.equal(listener.tls.mode, "Terminate");
    assert.deepEqual(listener.tls.certificateRefs, [
      { name: "app-example-test-tls" },
    ]);
    assert.equal(
      listeners.metadata.annotations["cert-manager.io/cluster-issuer"],
      "letsencrypt",
    );
  });

  test("is named without dots, which envoy reads as the end of a cluster name", () => {
    const [, route] = objects();
    assert.equal(route.metadata.name, "app-example-test");
  });

  test("a rule with no match is the root path, and a timeout is only there if given", () => {
    const [, route] = objects();
    assert.deepEqual(route.spec.rules, [
      {
        backendRefs: [{ kind: "Service", name: "svc", port: 80 }],
        matches: [{ path: { type: "PathPrefix", value: "/" } }],
      },
    ]);
    const [, timed] = objects({
      path: "/api",
      pathType: "Exact",
      timeout: "30s",
    });
    assert.equal(timed.spec.rules[0].timeouts.request, "30s");
    assert.deepEqual(timed.spec.rules[0].matches, [
      { path: { type: "Exact", value: "/api" } },
    ]);
  });
});

describe("routes on an internal gateway", () => {
  const gateway = { name: "app", namespace: "app" };
  const to = { kind: "Service", name: "svc" };

  test("attach to the gateway in its own namespace, and are published nowhere", () => {
    const [listeners, route] = new HttpRoute(gateway, "app.example.test")
      .match(to, 80)
      .objects();
    assert.equal(listeners.spec.parentRef.name, "app");
    assert.equal(listeners.spec.parentRef.namespace, "app");
    assert.deepEqual(route.metadata.annotations, {});
    assert.deepEqual(route.spec.hostnames, ["app.example.test"]);
  });

  test("are named apart from the route of a vlan gateway for the same hostname", () => {
    const names = (g: any) => {
      const [listeners, route] = new HttpRoute(g, "app.example.test")
        .match(to, 80)
        .objects();
      return [
        listeners.metadata.name,
        listeners.spec.listeners[0].tls.certificateRefs[0].name,
        route.metadata.name,
      ];
    };
    const [a, b, c] = names("family");
    const [x, y, z] = names(gateway);
    assert.notEqual(a, x);
    assert.notEqual(b, y);
    assert.notEqual(c, z);
    assert.deepEqual(
      [x, y, z],
      [
        "app.example.test.internal",
        "app-example-test-internal-tls",
        "app-example-test-internal",
      ],
    );
  });

  test("ports are named apart too", () => {
    const [tcpListeners, tcp] = tcpRoute(gateway, "h.example.test", 22, to, 22);
    assert.equal(tcpListeners.metadata.name, "h.example.test-tcp-22.internal");
    assert.equal(tcp.metadata.name, "h-example-test-22-internal");
  });
});

describe("GrpcRoute timeouts", () => {
  test("a timeout adds a backend traffic policy, and none adds nothing", () => {
    const kinds = (timeout?: string) =>
      new GrpcRoute("family", "g.example.test", { timeout })
        .match({ kind: "Service", name: "svc" }, 1)
        .objects()
        .map((o) => o.kind);
    assert.deepEqual(kinds(), ["ListenerSet", "GRPCRoute"]);
    assert.deepEqual(kinds("1m"), [
      "ListenerSet",
      "GRPCRoute",
      "BackendTrafficPolicy",
    ]);
  });
});

describe("GrpcRoute policy", () => {
  test("targets the route by its name", () => {
    const objects = new GrpcRoute("family", "g.example.test", { timeout: "1m" })
      .match({ kind: "Service", name: "svc" }, 1)
      .objects();
    const route = objects.find((o) => o.kind === "GRPCRoute")!;
    const policy = objects.find((o) => o.kind === "BackendTrafficPolicy")!;
    assert.equal(policy.spec.targetRefs[0].name, route.metadata.name);
  });
});

describe("tcpRoute and udpRoute", () => {
  const to = { kind: "Service", name: "svc" };

  test("a port on a hostname, with no tls, and a listener named for the protocol", () => {
    const [tcpListeners, tcp] = tcpRoute(
      "family",
      "h.example.test",
      22,
      to,
      2222,
    );
    const [udpListeners, udp] = udpRoute(
      "family",
      "h.example.test",
      53,
      to,
      5353,
    );
    assert.equal(tcpListeners.spec.listeners[0].protocol, "TCP");
    assert.equal(udpListeners.spec.listeners[0].protocol, "UDP");
    assert.equal("tls" in tcpListeners.spec.listeners[0], false);
    assert.equal(
      "annotations" in tcpListeners.metadata,
      false,
      "no certificate is issued",
    );
    assert.equal(tcpListeners.metadata.name, "h.example.test-tcp-22");
    assert.equal(udpListeners.metadata.name, "h.example.test-udp-53");
    assert.equal(tcp.metadata.name, "h-example-test-22");
    assert.deepEqual(tcp.spec.rules[0].backendRefs, [
      { kind: "Service", name: "svc", port: 2222 },
    ]);
    assert.equal(udp.spec.rules[0].backendRefs[0].port, 5353);
  });
});

describe("internalGatewayIp", () => {
  test("is the configured address of a gateway", () => {
    assert.equal(internalGatewayIp("forgejo"), internalGateways.forgejo.ip);
  });

  test("refuses a gateway with no address", () => {
    assert.throws(
      () => internalGatewayIp("nothing"),
      /not an internal gateway/,
    );
  });

  test("gives every gateway its own address, within the pool", () => {
    const ips = Object.values(internalGateways).map((g) => g.ip);
    assert.equal(new Set(ips).size, ips.length);
    const { start, stop } = internalGatewayRange;
    const last = (ip: string) => Number(ip.split(".")[3]);
    const prefix = (ip: string) => ip.split(".").slice(0, 3).join(".");
    for (const ip of ips) {
      assert.equal(prefix(ip), prefix(start));
      assert.ok(
        last(ip) >= last(start) && last(ip) <= last(stop),
        `${ip} is outside the pool`,
      );
    }
  });
});

describe("internalGateway", () => {
  const gateway = internalGateway({ name: "forgejo", namespace: "forgejo" });

  test("asks for its address, and is labelled for the pool and the advertisement", () => {
    assert.equal(
      gateway.spec.infrastructure.annotations["lbipam.cilium.io/ips"],
      internalGatewayIp("forgejo"),
    );
    assert.equal(
      gateway.spec.infrastructure.labels[internalGatewayLabel],
      "true",
    );
  });

  test("takes listeners only from its own namespace, and admits no route of its own", () => {
    assert.equal(gateway.spec.allowedListeners.namespaces.from, "Same");
    assert.equal(
      gateway.spec.listeners[0].allowedRoutes.namespaces.from,
      "Selector",
    );
  });
});

describe("gatewayPolicy", () => {
  const policy = gatewayPolicy("app");

  test("targets its gateway, and keeps escaped slashes in paths as sent", () => {
    assert.deepEqual(policy.spec.targetRefs, [
      { group: "gateway.networking.k8s.io", kind: "Gateway", name: "app" },
    ]);
    assert.equal(policy.spec.path.escapedSlashesAction, "KeepUnchanged");
  });
});

describe("checkGatewayAddresses", () => {
  const gateway = (name: string, ip?: string) => ({
    kind: "Gateway",
    metadata: { name, namespace: name },
    spec: {
      infrastructure: ip ? { annotations: { "lbipam.cilium.io/ips": ip } } : {},
    },
  });

  test("accepts distinct addresses, and gateways that ask for none", () => {
    checkGatewayAddresses([
      gateway("a", "10.200.0.2"),
      gateway("b", "10.200.0.3"),
      gateway("c"),
      { kind: "Service", metadata: { name: "x" } },
    ]);
  });

  test("names the two gateways that share an address", () => {
    assert.throws(
      () =>
        checkGatewayAddresses([
          gateway("a", "10.200.0.2"),
          gateway("b", "10.200.0.2"),
        ]),
      /a\/a and b\/b both have the address 10\.200\.0\.2/,
    );
  });
});
