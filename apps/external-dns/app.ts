import type { AppFunction } from "../../tools/lib/app.ts";
import { prometheusRules } from "../../tools/lib/k8s/monitoring.ts";
import {
  dns,
  pod,
  tcp,
  type NetworkFunction,
} from "../../tools/lib/k8s/network-policy.ts";

export const app: AppFunction = async (h) => {
  const ns = h.namespace();

  const externalDns = h.helmImage(
    "registry.k8s.io/external-dns/external-dns:v0.24.0",
  );

  const mikrotik = await ns.helm(
    "https://kubernetes-sigs.github.io/external-dns/external-dns?version=1.24.0",
    {
      release: "external-dns-mikrotik",
      values: {
        annotationFilter: "homelab.benfiola.com/use-external-dns-mikrotik",
        enableGatewayListenerSets: true,
        image: externalDns,
        nameOverride: "external-dns-mikrotik",
        policy: "sync",
        serviceMonitor: { enabled: true },
        provider: {
          name: "webhook",
          webhook: {
            env: [
              { name: "MIKROTIK_BASEURL", value: "http://router.fiola.dev" },
              {
                name: "MIKROTIK_PASSWORD",
                valueFrom: {
                  secretKeyRef: { name: "secrets", key: "routeros-password" },
                },
              },
              {
                name: "MIKROTIK_USERNAME",
                valueFrom: {
                  configMapKeyRef: { name: "config", key: "routeros-username" },
                },
              },
            ],
            image: h.helmImage(
              "ghcr.io/mirceanton/external-dns-provider-mikrotik:v1.6.3",
            ),
            securityContext: {
              allowPrivilegeEscalation: false,
              capabilities: { drop: ["ALL"] },
              privileged: false,
              runAsGroup: 1000,
              runAsNonRoot: true,
              runAsUser: 1000,
            },
          },
        },
        sources: [
          "gateway-grpcroute",
          "gateway-httproute",
          "gateway-tcproute",
          "gateway-tlsroute",
          "gateway-udproute",
        ],
      },
    },
  );

  const cloudflare = await ns.helm(
    "https://kubernetes-sigs.github.io/external-dns/external-dns?version=1.24.0",
    {
      release: "external-dns-cloudflare",
      values: {
        annotationFilter: "homelab.benfiola.com/use-external-dns-cloudflare",
        enableGatewayListenerSets: true,
        image: externalDns,
        env: [
          {
            name: "CF_API_TOKEN",
            valueFrom: {
              secretKeyRef: { name: "secrets", key: "cloudflare-api-token" },
            },
          },
        ],
        nameOverride: "external-dns-cloudflare",
        policy: "sync",
        serviceMonitor: { enabled: true },
        provider: { name: "cloudflare" },
        sources: [
          "gateway-grpcroute",
          "gateway-httproute",
          "gateway-tcproute",
          "gateway-tlsroute",
          "gateway-udproute",
        ],
      },
      crds: false,
    },
  );

  ns.configMap("config", {
    "routeros-username": "external-dns",
  });

  ns.secrets("secrets", ["cloudflare-api-token", "routeros-password"]);

  const errorCounters = [
    "external_dns_registry_errors_total",
    "external_dns_source_errors_total",
    "external_dns_webhook_provider_adjustendpoints_errors_total",
    "external_dns_webhook_provider_applychanges_errors_total",
    "external_dns_webhook_provider_records_errors_total",
  ];

  ns.add(
    ...prometheusRules("alert", [
      {
        name: "external-dns",
        rules: [
          {
            alert: "ExternalDNSErrors",
            expr: errorCounters
              .map(
                (m) =>
                  `sum by (job) (rate(${m}{job=~"external-dns-.*"}[15m])) > 0`,
              )
              .join(" or "),
            for: "15m",
            labels: { severity: "warning" },
            annotations: {
              summary: "{{ $labels.job }} is hitting errors",
              description:
                "{{ $labels.job }} has been recording errors for 15 minutes, so DNS records may not be updating. Check its logs.",
            },
          },
          {
            alert: "ExternalDNSSyncStale",
            expr: 'time() - external_dns_controller_last_sync_timestamp_seconds{job=~"external-dns-.*"} > 1800',
            for: "5m",
            labels: { severity: "warning" },
            annotations: {
              summary: "{{ $labels.job }} has not synced recently",
              description:
                "{{ $labels.job }} last synced {{ $value | humanizeDuration }} ago. It normally syncs every minute.",
            },
          },
        ],
      },
    ]),
  );

  mikrotik.find("Deployment", "external-dns-mikrotik").vpa();

  cloudflare.find("Deployment", "external-dns-cloudflare").vpa();
};

export const network: NetworkFunction = (n) => {
  const cloudflare = n.subject(
    "external-dns-cloudflare",
    pod("external-dns-cloudflare", "external-dns"),
  );
  const mikrotik = n.subject(
    "external-dns-mikrotik",
    pod("external-dns-mikrotik", "external-dns"),
  );

  cloudflare
    .to(n.kubeApiServer, tcp(6443))
    .to(dns("api.cloudflare.com"), tcp(443));
  n.host.to(cloudflare, tcp(7979, 8080));
  n.ref("prometheus").to(cloudflare, tcp(7979));

  mikrotik.to(n.kubeApiServer, tcp(6443)).to(dns("router.fiola.dev"), tcp(80));
  n.host.to(mikrotik, tcp(7979, 8080));
  n.ref("prometheus").to(mikrotik, tcp(7979, 8080));
};
