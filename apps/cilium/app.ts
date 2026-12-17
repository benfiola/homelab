import type { AppFunction } from "../../tools/lib/app.ts";
import { assetsSyncGroup } from "../../tools/lib/k8s/assets.ts";
import { labelPattern } from "../../tools/lib/k8s/labels.ts";
import {
  internalGatewayLabel,
  internalGatewayRange,
} from "../../tools/lib/k8s/gateway.ts";
import {
  dashboard,
  dashboardConfigMaps,
  nodeInstance,
  prometheusRules,
} from "../../tools/lib/k8s/monitoring.ts";
import {
  cidrs,
  controlPlane,
  dns,
  dnsWildcard,
  health,
  host,
  icmpv4,
  kubeApiServer,
  kubeDns,
  labelled,
  nodes,
  pod,
  pods,
  tcp,
  udp,
  type NetworkFunction,
} from "../../tools/lib/k8s/network-policy.ts";

export const app: AppFunction = async (h) => {
  const ns = h.namespace({ privileged: true });

  const security = h.securityContext();
  const flowsPath = "/var/run/cilium/hubble/flows.log";

  // the chart labels the agent and envoy targets with their node. setting relabelings replaces that, so it is repeated
  const nodeRelabelings = [
    {
      sourceLabels: ["__meta_kubernetes_pod_node_name"],
      targetLabel: "node",
      action: "replace",
      replacement: "${1}",
    },
    nodeInstance(),
  ];

  const chart = await ns.helm("https://helm.cilium.io/cilium?version=1.20.5", {
    values: {
      bgpControlPlane: { enabled: true },
      bpf: { masquerade: true },
      cgroup: { automount: { enabled: false }, hostRoot: "/sys/fs/cgroup" },
      clustermesh: { policyDefaultLocalCluster: true },
      cni: { exclusive: false },
      dashboards: { enabled: true, annotations: { grafana_folder: h.app } },
      hostFirewall: { enabled: true },
      image: {
        ...h.helmImage("ghcr.io/benfiola/homelab-images/cilium:1.0.2"),
        digest: "",
        useDigest: false,
      },
      extraContainers: [
        {
          name: "hubble-flows",
          image: h.images.toolbox,
          command: ["tail", "-n", "0", "-F", flowsPath],
          resources: {
            requests: { cpu: "5m", memory: "8Mi" },
            limits: { memory: "32Mi" },
          },
          volumeMounts: [
            {
              name: "cilium-run",
              mountPath: "/var/run/cilium",
              readOnly: true,
            },
          ],
        },
      ],
      hubble: {
        export: {
          static: {
            enabled: true,
            filePath: flowsPath,
            allowList: ['{"event_type":[{"type":5}]}'],
            fieldMask: [
              "time",
              "verdict",
              "traffic_direction",
              "drop_reason_desc",
              "IP.source",
              "IP.destination",
              "l4",
              "source.identity",
              "source.namespace",
              "source.pod_name",
              "destination.identity",
              "destination.namespace",
              "destination.pod_name",
              "source_names",
              "destination_names",
              "egress_allowed_by",
              "ingress_allowed_by",
            ],
            fieldAggregate: [
              "verdict",
              "traffic_direction",
              "drop_reason_desc",
              "IP.source",
              "IP.destination",
              "l4.TCP.destination_port",
              "l4.UDP.destination_port",
              "l4.ICMPv4.type",
              "source.identity",
              "source.namespace",
              "source.pod_name",
              "destination.identity",
              "destination.namespace",
              "destination.pod_name",
              "source_names",
              "destination_names",
              "egress_allowed_by",
              "ingress_allowed_by",
            ],
            aggregationInterval: "10m",
            fileMaxSizeMb: 10,
            fileMaxBackups: 2,
          },
        },
        relay: {
          enabled: true,
          podSecurityContext: security.pod,
          prometheus: {
            enabled: true,
            serviceMonitor: { enabled: true },
          },
          securityContext: security.container,
        },
        tls: {
          auto: {
            method: "certmanager",
            certManagerIssuerRef: {
              group: "cert-manager.io",
              kind: "Issuer",
              name: "ca",
            },
          },
        },
        ui: {
          enabled: true,
          backend: { securityContext: security.container },
          frontend: { securityContext: security.container },
          securityContext: security.pod,
        },
      },
      ipam: { mode: "kubernetes" },
      k8sServiceHost: "localhost",
      k8sServicePort: 7445,
      kubeProxyReplacement: true,
      labels: `kubernetes\\.io/hostname k8s-app app node-role\\.kubernetes\\.io/control-plane gateway\\.envoyproxy\\.io/owning-gateway-name ${labelPattern}`,
      loadBalancer: { mode: "dsr", dsrDispatch: "geneve" },
      socketLB: { hostNamespaceOnly: true },
      nodeLabels:
        "io\\.cilium\\.k8s\\.policy\\.cluster node-role\\.kubernetes\\.io/control-plane kubernetes\\.io/hostname",
      nodeSelectorLabels: true,
      envoy: {
        prometheus: {
          serviceMonitor: { enabled: true, relabelings: nodeRelabelings },
        },
      },
      operator: {
        dashboards: { enabled: true, annotations: { grafana_folder: h.app } },
        podSecurityContext: security.pod,
        prometheus: {
          enabled: true,
          metricsService: true,
          serviceMonitor: { enabled: true },
        },
        securityContext: security.container,
        skipCRDCreation: true,
      },
      policyAuditMode: false,
      prometheus: {
        enabled: true,
        metrics: ["+cilium_bpf_syscall_duration_seconds"],
        serviceMonitor: { enabled: true, relabelings: nodeRelabelings },
      },
      policyEnforcementMode: "always",
      rollOutCiliumPods: true,
      tunnelProtocol: "geneve",
      securityContext: {
        capabilities: {
          ciliumAgent: [
            "CHOWN",
            "KILL",
            "NET_ADMIN",
            "NET_RAW",
            "IPC_LOCK",
            "SYS_ADMIN",
            "SYS_RESOURCE",
            "DAC_OVERRIDE",
            "FOWNER",
            "SETGID",
            "SETUID",
            "NET_BIND_SERVICE",
          ],
          cleanCiliumState: ["NET_ADMIN", "SYS_ADMIN", "SYS_RESOURCE"],
        },
      },
    },
  });

  const crds =
    "https://raw.githubusercontent.com/cilium/cilium/v1.20.5/pkg/k8s/apis/cilium.io/client/crds";
  for (const file of [
    "v2/ciliumbgpadvertisements",
    "v2/ciliumbgpclusterconfigs",
    "v2/ciliumbgpnodeconfigoverrides",
    "v2/ciliumbgpnodeconfigs",
    "v2/ciliumbgppeerconfigs",
    "v2/ciliumcidrgroups",
    "v2/ciliumclusterwideenvoyconfigs",
    "v2/ciliumclusterwidenetworkpolicies",
    "v2/ciliumegressgatewaypolicies",
    "v2/ciliumendpoints",
    "v2/ciliumenvoyconfigs",
    "v2/ciliumidentities",
    "v2/ciliumloadbalancerippools",
    "v2/ciliumlocalredirectpolicies",
    "v2/ciliumnetworkpolicies",
    "v2/ciliumnodeconfigs",
    "v2/ciliumnodes",
    "v2alpha1/ciliumdatapathplugins",
    "v2alpha1/ciliumendpointslices",
    "v2alpha1/ciliumgatewayclassconfigs",
    "v2alpha1/ciliuml2announcementpolicies",
    "v2alpha1/ciliumpodippools",
  ]) {
    await ns.manifest(`${crds}/${file}.yaml`);
  }

  ns.add({
    apiVersion: "cert-manager.io/v1",
    kind: "Certificate",
    metadata: {
      name: "ca",
    },
    spec: {
      commonName: "Cilium CA",
      duration: "87600h",
      isCA: true,
      issuerRef: {
        group: "cert-manager.io",
        kind: "ClusterIssuer",
        name: "self-signed",
      },
      privateKey: {
        rotationPolicy: "Never",
      },
      secretName: "ca-certs",
    },
  });

  ns.add({
    apiVersion: "cert-manager.io/v1",
    kind: "Issuer",
    metadata: {
      name: "ca",
    },
    spec: {
      ca: {
        secretName: "ca-certs",
      },
    },
  });

  ns.add({
    apiVersion: "cilium.io/v2",
    kind: "CiliumLoadBalancerIPPool",
    metadata: {
      name: "default",
    },
    spec: {
      serviceSelector: {
        matchExpressions: [
          { key: internalGatewayLabel, operator: "DoesNotExist" },
        ],
      },
      blocks: [
        {
          start: "192.168.33.2",
          stop: "192.168.33.254",
        },
      ],
    },
  });

  ns.add({
    apiVersion: "cilium.io/v2",
    kind: "CiliumLoadBalancerIPPool",
    metadata: {
      name: "internal-gateways",
    },
    spec: {
      serviceSelector: { matchLabels: { [internalGatewayLabel]: "true" } },
      blocks: [internalGatewayRange],
    },
  });

  ns.add({
    apiVersion: "cilium.io/v2",
    kind: "CiliumBGPAdvertisement",
    metadata: {
      labels: {
        "homelab/bgp-advertisement": "router",
      },
      name: "router",
    },
    spec: {
      advertisements: [
        {
          advertisementType: "Service",
          selector: {
            matchExpressions: [
              {
                key: internalGatewayLabel,
                operator: "DoesNotExist",
              },
            ],
          },
          service: {
            addresses: ["LoadBalancerIP"],
          },
        },
      ],
    },
  });

  ns.add({
    apiVersion: "cilium.io/v2",
    kind: "CiliumBGPPeerConfig",
    metadata: {
      name: "router",
    },
    spec: {
      families: [
        {
          advertisements: {
            matchLabels: {
              "homelab/bgp-advertisement": "router",
            },
          },
          afi: "ipv4",
          safi: "unicast",
        },
      ],
      gracefulRestart: {
        enabled: true,
        restartTimeSeconds: 15,
      },
      timers: {
        connectRetryTimeSeconds: 5,
        holdTimeSeconds: 9,
        keepAliveTimeSeconds: 3,
      },
    },
  });

  ns.add({
    apiVersion: "cilium.io/v2",
    kind: "CiliumBGPClusterConfig",
    metadata: {
      name: "default",
    },
    spec: {
      bgpInstances: [
        {
          localASN: 64512,
          localPort: 179,
          name: "default",
          peers: [
            {
              name: "router",
              peerASN: 64512,
              peerAddress: "192.168.32.1",
              peerConfigRef: {
                name: "router",
              },
            },
          ],
        },
      ],
    },
  });

  const flows = await ns.jsonnet("main.jsonnet");
  ns.add(...dashboardConfigMaps(h.app, flows.dashboards));

  const advisory = { advisory: true };
  h.postRender((e) => {
    dashboard(e, "cilium-dashboard", (d) =>
      d.dropPanels(
        "IPv6 Conntrack TCP",
        "IPv6 Conntrack Non-TCP",
        "kvstore",
        "# operations (sum all nodes)",
        "# operations (max node)",
        "latency (average node)",
        "latency (max node)",
        "Events received (average node)",
        "Service Updates",
        "Service Events",
        "Pod Events",
        "Namespace Events",
        "Endpoints Events",
        "NetworkPolicy Events",
        "CiliumNetworkPolicy Events",
      ),
    );
    dashboard(e, "cilium-operator-dashboard", (d) => d.dropRows("IPAM"));
  });

  ns.add(
    ...prometheusRules("alert", [
      {
        name: "cilium",
        rules: [
          {
            alert: "CiliumNodeUnreachable",
            expr: "cilium_unreachable_nodes > 0",
            for: "10m",
            labels: { severity: "warning" },
            annotations: {
              summary: "{{ $labels.node }} cannot reach other nodes",
              description:
                "The cilium agent on {{ $labels.node }} has had {{ $value }} unreachable node(s) for 10 minutes. Pod traffic between nodes may be failing.",
            },
          },
          {
            alert: "CiliumHealthEndpointsUnreachable",
            expr: "cilium_unreachable_health_endpoints > 0",
            for: "10m",
            labels: { severity: "warning" },
            annotations: {
              summary:
                "{{ $labels.node }} cannot reach other nodes' health endpoints",
              description:
                "The cilium agent on {{ $labels.node }} has had {{ $value }} unreachable health endpoint(s) for 10 minutes.",
            },
          },
          {
            alert: "CiliumControllersFailing",
            expr: "cilium_controllers_failing > 0",
            for: "15m",
            labels: { severity: "warning" },
            annotations: {
              summary: "cilium controllers are failing on {{ $labels.node }}",
              description:
                "{{ $value }} cilium controller(s) on {{ $labels.node }} have been failing for 15 minutes.",
            },
          },
        ],
      },
    ]),
  );

  chart.find("DaemonSet", "cilium").vpa(advisory);
  chart.find("DaemonSet", "cilium-envoy").vpa(advisory);
  chart.find("Deployment", "cilium-operator").vpa(advisory);
  chart.find("Deployment", "hubble-relay").vpa();
  chart.find("Deployment", "hubble-ui").vpa();

  ns.grpcRoute("infrastructure", "flows.fiola.dev", { timeout: "0s" }).match(
    { kind: "Service", name: "hubble-relay" },
    80,
  );
};

export const network: NetworkFunction = (n) => {
  const hubbleRelay = n.subject(
    "cilium-hubble-relay",
    pod("hubble-relay", "cilium"),
  );
  const hubbleUi = n.subject("cilium-hubble-ui", pod("hubble-ui", "cilium"));

  hubbleRelay.to(n.nodes, tcp(4244));
  n.host.to(hubbleRelay, tcp(4222));
  n.ref("gateway-infrastructure").to(hubbleRelay, tcp(4245));
  n.ref("prometheus").to(hubbleRelay, tcp(9966));

  hubbleUi.to(hubbleRelay, tcp(4245)).to(n.kubeApiServer, tcp(6443));
  n.host.to(hubbleUi, tcp(8081));

  // broad host-firewall policies
  n.subject("control-plane", controlPlane());
  n.subject("kube-apiserver", kubeApiServer());
  n.subject("host", host());
  n.subject("kube-dns", kubeDns());
  n.subject("nodes", nodes());
  n.subject("pods", pods());
  n.subject("health", health());

  // assets
  n.subject("assets-sync", labelled(assetsSyncGroup, "*"))
    .to(dns("*.backblazeb2.com"), tcp(443))
    .to(dns("*.backblaze.com"), tcp(443));
  // bgp
  n.nodes
    .from(cidrs("192.168.32.1/32"), tcp(179))
    .to(cidrs("192.168.32.1/32"), tcp(179));
  // cilium health
  n.nodes.to(n.nodes, tcp(4240));
  // dhcp
  n.nodes.to(cidrs("192.168.32.1/32"), udp(67));
  // dns
  n.nodes.to(cidrs("192.168.88.1/32"), tcp(53), udp(53));
  // geneve
  n.nodes.to(n.nodes, udp(6081));
  // health
  n.nodes.to(n.health);
  // icmp
  n.nodes.to(n.nodes, icmpv4(5, 8));
  n.nodes.to(n.pods, icmpv4(5, 8));
  // image registries
  // cilium's dns-based host policies are beta and route through the agent's own dns proxy, which
  // breaks during agent restarts; a wildcard egress avoids that risk for something this foundational
  n.nodes.to(cidrs("0.0.0.0/0"), tcp(443));
  // kube-apiserver
  n.nodes.to(n.controlPlane, tcp(6443));
  n.controlPlane.from(cidrs("192.168.32.0/24", "192.168.34.0/24"), tcp(6443));
  // kubelet
  n.nodes.to(n.nodes, tcp(10250));
  // kube-system
  n.nodes.to(n.kubeDns, tcp(53), udp(53));
  n.host.to(n.kubeDns, tcp(8080, 8181));
  n.kubeDns
    .to(n.kubeApiServer, tcp(6443))
    .to(cidrs("192.168.88.1/32"), tcp(53), udp(53));
  n.pods.to(n.kubeDns, tcp(53), udp(53), dnsWildcard());
  // talos
  n.nodes.to(n.nodes, tcp(50000));
  n.controlPlane.from(cidrs("192.168.32.0/24", "192.168.34.0/24"), tcp(50000));
  n.nodes.to(n.controlPlane, tcp(50001));
  // timeserver
  n.nodes.to(cidrs("192.168.32.1/32"), udp(123));
};
