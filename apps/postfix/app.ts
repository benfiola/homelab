import type { AppFunction } from "../../tools/lib/app.ts";
import {
  dns,
  pod,
  tcp,
  type NetworkFunction,
} from "../../tools/lib/k8s/network-policy.ts";

export const app: AppFunction = async (h) => {
  const apps = ["alertmanager", "forgejo"];
  const relayhost = "[smtp.mailgun.org]:587";

  const ns = h.namespace({ privileged: true });

  const lines = apps.map((app) => {
    const email = `${app}@cluster.fiola.dev`;
    const ref = h.secretRef(`${app}-mailgun-smtp-password`);
    return `${email} ${email}:${ref}`;
  });
  ns.templatedSecrets("sender-auth", {
    sasl_passwd: lines.join("\n") + "\n",
  });

  const senderAuthDir = "/etc/postfix-sender-auth";
  const chart = await ns.helm(
    "https://bokysan.github.io/docker-postfix/mail?version=5.2.1",
    {
      release: "postfix",
      values: {
        config: {
          general: {
            ALLOW_EMPTY_SENDER_DOMAINS: "true",
            RELAYHOST: relayhost,
          },
          postfix: {
            transport_maps: "inline:{ postfix-mail-0=discard: }",
            maximal_queue_lifetime: "1h",
            bounce_queue_lifetime: "1h",
            smtp_sender_dependent_authentication: "yes",
            smtp_sasl_auth_enable: "yes",
            smtp_sasl_password_maps: `texthash:${senderAuthDir}/sasl_passwd`,
            smtp_sasl_security_options: "noanonymous",
            smtp_sasl_tls_security_options: "noanonymous",
          },
        },
        extraVolumes: [
          {
            name: "sender-auth",
            secret: { secretName: "sender-auth", defaultMode: 0o600 },
          },
        ],
        extraVolumeMounts: [
          { name: "sender-auth", mountPath: senderAuthDir, readOnly: true },
        ],
        metrics: { enabled: true, serviceMonitor: { enabled: true } },
        recreateOnRedeploy: false,
        container: {
          postfix: {
            securityContext: {
              allowPrivilegeEscalation: false,
              capabilities: {
                drop: ["ALL"],
                add: [
                  "CHOWN",
                  "DAC_OVERRIDE",
                  "NET_BIND_SERVICE",
                  "SYS_CHROOT",
                  "SETGID",
                  "SETUID",
                ],
              },
              runAsNonRoot: false,
              runAsUser: 0,
              runAsGroup: 0,
            },
          },
        },
        persistence: { enabled: false },
        pod: {
          annotations: { "app.kubernetes.io/name": "postfix" },
          securityContext: {
            fsGroup: 0,
            runAsNonRoot: false,
            runAsUser: 0,
            runAsGroup: 0,
            seccompProfile: { type: "RuntimeDefault" },
          },
        },
        resources: null,
      },
    },
  );
  chart.find("StatefulSet", "postfix-mail").vpa();
};

export const network: NetworkFunction = (n) => {
  const postfix = n.subject("postfix", pod("mail", "postfix"));

  postfix.to(dns("smtp.mailgun.org"), tcp(587));
  n.host.to(postfix, tcp(9154));
  n.ref("prometheus").to(postfix, tcp(9154));
};
