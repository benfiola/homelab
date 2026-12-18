import { compact } from "../object.ts";

type Obj = Record<string, any>;

// ingress: one gateway per vlan. every route is exposed through a ListenerSet attached
// to the gateway; https routes get a certificate from the 'letsencrypt' cluster issuer.
export const gateways = [
  "family",
  "personal",
  "infrastructure",
  "friends",
] as const;
export type Gateway = (typeof gateways)[number];

// facilitates split-horizon dns for internal cluster traffic where needed
export interface InternalGateway {
  readonly name: string;
  readonly namespace: string;
}

export type GatewayRef = Gateway | InternalGateway;

const parentOf = (gateway: GatewayRef) =>
  typeof gateway === "string"
    ? { name: gateway, namespace: "gateway" }
    : { name: gateway.name, namespace: gateway.namespace };

export const internalGatewayLabel = "homelab.benfiola.com/internal-gateway";

const addressAnnotation = "lbipam.cilium.io/ips";

// internal gateways are only ever reached through service translation on a node or pod (cilium
// rewrites the address to an envoy pod before a packet exists), so nothing routes these
// addresses. they share the 10.x space of the cluster's own virtual addresses, and must stay clear
// of them: pods are 10.244.0.0/16 and services 10.96.0.0/12 (talos' defaults)
export const internalGatewayRange = {
  start: "10.200.0.2",
  stop: "10.200.0.254",
};

// every internal gateway, by name (the namespace of the app that owns it): its address, and the
// hostnames it serves. explicit so that what is told the address (pods, via `internalHost`; nodes,
// via talos' hosts) agrees with the gateway
export interface InternalGatewayConfig {
  ip: string;
  hostnames: string[];
}

export const internalGateways: Record<string, InternalGatewayConfig> = {
  forgejo: { ip: "10.200.0.2", hostnames: ["git.fiola.dev"] },
};

const internalGatewayConfig = (name: string): InternalGatewayConfig => {
  const config = internalGateways[name];
  if (config === undefined) {
    throw new Error(
      `${name} is not an internal gateway: add it to internalGateways in tools/lib/k8s/gateway.ts`,
    );
  }
  return config;
};

export const internalGatewayIp = (name: string) =>
  internalGatewayConfig(name).ip;

// the hostnames an internal gateway serves
export const internalGatewayHostnames = (name: string) =>
  internalGatewayConfig(name).hostnames;

// the traffic policy for a gateway: escaped slashes (%2F) in a path reach the app as sent. envoy's
// default rewrites them to `/` and redirects, which asks for a different resource
export const gatewayPolicy = (name: string): Obj => ({
  apiVersion: "gateway.envoyproxy.io/v1alpha1",
  kind: "ClientTrafficPolicy",
  metadata: { name },
  spec: {
    targetRefs: [{ group: "gateway.networking.k8s.io", kind: "Gateway", name }],
    path: { escapedSlashesAction: "KeepUnchanged" },
  },
});

export const internalGateway = ({ name, namespace }: InternalGateway): Obj => ({
  apiVersion: "gateway.networking.k8s.io/v1",
  kind: "Gateway",
  metadata: { name, namespace },
  spec: {
    gatewayClassName: "default",
    infrastructure: {
      annotations: { [addressAnnotation]: internalGatewayIp(name) },
      labels: { [internalGatewayLabel]: "true" },
    },
    // a route from another namespace would reach a second app
    allowedListeners: { namespaces: { from: "Same" } },
    listeners: [
      {
        name: "placeholder",
        port: 80,
        protocol: "HTTP",
        allowedRoutes: {
          namespaces: {
            from: "Selector",
            selector: {
              matchExpressions: [
                { key: "homelab/does-not-exist", operator: "Exists" },
              ],
            },
          },
        },
      },
    ],
  },
});

// two gateways may not share an address
export const checkGatewayAddresses = (objects: Obj[]): void => {
  const owners = new Map<string, string>();
  for (const object of objects) {
    const ip =
      object.kind === "Gateway"
        ? object.spec?.infrastructure?.annotations?.[addressAnnotation]
        : undefined;
    if (typeof ip !== "string") {
      continue;
    }
    const owner = `${object.metadata.namespace}/${object.metadata.name}`;
    const existing = owners.get(ip);
    if (existing) {
      throw new Error(
        `the gateways ${existing} and ${owner} both have the address ${ip}`,
      );
    }
    owners.set(ip, owner);
  }
};

const annotations = {
  useMikrotik: "homelab.benfiola.com/use-external-dns-mikrotik",
  useCloudflare: "homelab.benfiola.com/use-external-dns-cloudflare",
  hostname: "external-dns.kubernetes.io/hostname",
} as const;

// which external-dns instances publish a gateway's routes
const gatewayAnnotations: Record<Gateway, string[]> = {
  family: [annotations.useMikrotik],
  personal: [annotations.useMikrotik],
  infrastructure: [annotations.useMikrotik],
  friends: [annotations.useMikrotik, annotations.useCloudflare],
};

const publish = (gateway: GatewayRef) =>
  typeof gateway === "string"
    ? Object.fromEntries(gatewayAnnotations[gateway].map((a) => [a, ""]))
    : {};

// something a route can send traffic to: a Service (as created by `Workload.service`) or
// just its kind and name
export type Target =
  { kind: string; name: string } | { kind: string; metadata: { name: string } };

const ref = (to: Target) => ({
  kind: to.kind,
  name: "name" in to ? to.name : to.metadata.name,
});

const protocols = {
  GRPCRoute: "HTTPS",
  HTTPRoute: "HTTPS",
  TCPRoute: "TCP",
  UDPRoute: "UDP",
} as const;

type RouteKind = keyof typeof protocols;

const listenerSet = (opts: {
  gateway: GatewayRef;
  name: string;
  routeKind: RouteKind;
  port: number;
  hostname?: string;
}): Obj => {
  const { gateway, name, port, hostname, routeKind } = opts;
  const protocol = protocols[routeKind];
  const https = protocol === "HTTPS";

  return compact({
    apiVersion: "gateway.networking.k8s.io/v1",
    kind: "ListenerSet",
    metadata: {
      name,
      annotations: https
        ? { "cert-manager.io/cluster-issuer": "letsencrypt" }
        : undefined,
    },
    spec: {
      parentRef: {
        group: "gateway.networking.k8s.io",
        kind: "Gateway",
        ...parentOf(gateway),
      },
      listeners: [
        {
          name,
          hostname,
          port,
          protocol,
          ...(https && {
            tls: {
              mode: "Terminate",
              certificateRefs: [{ name: `${name.replaceAll(".", "-")}-tls` }],
            },
          }),
          allowedRoutes: {
            namespaces: { from: "Same" },
            kinds: [{ group: "gateway.networking.k8s.io", kind: routeKind }],
          },
        },
      ],
    },
  });
};

const routeName = (name: string) => name.replaceAll(".", "-");

// an internal gateway serves hostnames that a vlan's gateway does too, in the same namespace
const scoped = (gateway: GatewayRef, name: string) =>
  typeof gateway === "string" ? name : `${name}.internal`;

const route = (kind: RouteKind, metadata: Obj, spec: Obj): Obj => ({
  apiVersion: "gateway.networking.k8s.io/v1",
  kind,
  metadata,
  spec,
});

// the https listener of a hostname, and the route attached to it
const hostRoutes = (
  kind: "HTTPRoute" | "GRPCRoute",
  gateway: GatewayRef,
  hostname: string,
  rules: Obj[],
): Obj[] => {
  const name = scoped(gateway, hostname);
  return [
    listenerSet({ gateway, name, hostname, port: 443, routeKind: kind }),
    route(
      kind,
      { name: routeName(name), annotations: publish(gateway) },
      {
        hostnames: [hostname],
        parentRefs: [{ kind: "ListenerSet", name, sectionName: name }],
        rules,
      },
    ),
  ];
};

export interface HttpMatch {
  path?: string;
  pathType?: "Exact" | "PathPrefix" | "RegularExpression";
  timeout?: string;
}

// an https route for a hostname; add where it sends traffic with `match`
export class HttpRoute {
  private readonly listener: Obj;
  private readonly route: Obj;

  constructor(gateway: GatewayRef, hostname: string) {
    [this.listener, this.route] = hostRoutes(
      "HTTPRoute",
      gateway,
      hostname,
      [],
    );
  }

  match(to: Target, port: number, ...matches: HttpMatch[]): this {
    for (const {
      path = "/",
      pathType = "PathPrefix",
      timeout,
    } of matches.length ? matches : [{}]) {
      this.route.spec.rules.push({
        backendRefs: [{ ...ref(to), port }],
        matches: [{ path: { type: pathType, value: path } }],
        ...(timeout && { timeouts: { request: timeout } }),
      });
    }
    return this;
  }

  objects(): Obj[] {
    return [this.listener, this.route];
  }
}

export interface GrpcMatch {
  service?: string;
  method?: string;
  type?: "Exact" | "RegularExpression";
}

// an https route for grpc traffic; `timeout` also adds a BackendTrafficPolicy
export class GrpcRoute {
  private readonly listener: Obj;
  private readonly route: Obj;
  private readonly policy?: Obj;

  constructor(
    gateway: GatewayRef,
    hostname: string,
    opts: { timeout?: string } = {},
  ) {
    [this.listener, this.route] = hostRoutes(
      "GRPCRoute",
      gateway,
      hostname,
      [],
    );
    if (opts.timeout) {
      this.policy = {
        apiVersion: "gateway.envoyproxy.io/v1alpha1",
        kind: "BackendTrafficPolicy",
        metadata: { name: scoped(gateway, hostname) },
        spec: {
          targetRefs: [
            {
              group: "gateway.networking.k8s.io",
              kind: "GRPCRoute",
              name: routeName(scoped(gateway, hostname)),
            },
          ],
          timeout: {
            http: {
              maxStreamDuration: opts.timeout,
              requestTimeout: opts.timeout,
            },
          },
        },
      };
    }
  }

  match(to: Target, port: number, ...matches: GrpcMatch[]): this {
    for (const { service, method, type } of matches.length ? matches : [{}]) {
      const hasMethodMatch = service !== undefined || method !== undefined;
      this.route.spec.rules.push({
        backendRefs: [{ ...ref(to), port }],
        ...(hasMethodMatch && {
          matches: [{ method: { service, method, type } }],
        }),
      });
    }
    return this;
  }

  objects(): Obj[] {
    const objects = [this.listener, this.route, this.policy].filter(
      (o): o is Obj => o !== undefined,
    );
    return compact(objects);
  }
}

// a plain tcp or udp port on a hostname, sent to a port on a Service
const portRoute = (
  routeKind: "TCPRoute" | "UDPRoute",
  gateway: GatewayRef,
  hostname: string,
  fromPort: number,
  to: Target,
  toPort: number,
): Obj[] => {
  const name = routeName(scoped(gateway, `${hostname}-${fromPort}`));
  const listener = scoped(
    gateway,
    `${hostname}-${routeKind === "TCPRoute" ? "tcp" : "udp"}-${fromPort}`,
  );
  return [
    listenerSet({ gateway, name: listener, port: fromPort, routeKind }),
    route(
      routeKind,
      {
        name,
        annotations: {
          ...(typeof gateway === "string" && {
            [annotations.hostname]: hostname,
          }),
          ...publish(gateway),
        },
      },
      {
        parentRefs: [
          {
            kind: "ListenerSet",
            name: listener,
            sectionName: listener,
            port: fromPort,
          },
        ],
        rules: [{ backendRefs: [{ ...ref(to), port: toPort }] }],
      },
    ),
  ];
};

export const tcpRoute = (
  gateway: GatewayRef,
  hostname: string,
  fromPort: number,
  to: Target,
  toPort: number,
) => portRoute("TCPRoute", gateway, hostname, fromPort, to, toPort);

export const udpRoute = (
  gateway: GatewayRef,
  hostname: string,
  fromPort: number,
  to: Target,
  toPort: number,
) => portRoute("UDPRoute", gateway, hostname, fromPort, to, toPort);
