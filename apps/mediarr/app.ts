import type { AppFunction, Env, Workload } from "../../tools/lib/app.ts";
import {
  dashboardConfigMaps,
  nasShareAlerts,
  prometheusRules,
} from "../../tools/lib/k8s/monitoring.ts";
import {
  cidrs,
  dns,
  icmpv4,
  pod,
  tcp,
  udp,
  type NetworkFunction,
} from "../../tools/lib/k8s/network-policy.ts";

export const app: AppFunction = async (h) => {
  const ns = h.namespace({ privileged: true });

  const secrets = ns.secrets("secrets", [
    "jellyfin-api-key",
    "prowlarr-api-key",
    "radarr-api-key",
    "sabnzbd-api-key",
    "seerr-api-key",
    "sonarr-api-key",
    "vpn-server-countries",
    "vpn-server-cities",
    "vpn-wireguard-private-key",
  ]);
  ns.nasVolume("media");

  // what the scripts share: the data volume's marker of being initialized, and the vpn's routing
  const initialized = { dir: "/data", file: "/data/.initialized" };
  const vpn = { table: "51820", interface: "tun0", mss: "1300" };

  const scripts = ns.configMap(
    "mediarr-mediarr-config-map-scripts",
    h.files(
      "init-data.sh",
      "wait-for-data-init.sh",
      "mss-clamp.sh",
      "run-speed-check.sh",
      "clear-ip-rules.sh",
    ),
  );

  const toolbox = h.images.toolbox;
  const data = { pvc: { name: "media" } };
  const linuxserver = { PUID: "1000", PGID: "1000", TZ: h.timezone };
  // linuxserver images run as root and write their files as PUID 1000, group root: their backups
  // run as that owner, not as the workload, to read every file
  const linuxserverFiles = { securityContext: { uid: 1000, gid: 0 } };
  // the *arr apps' shared settings
  const arr = (name: string) => ({
    [`${name}__APP__INSTANCENAME`]: name[0] + name.slice(1).toLowerCase(),
    [`${name}__APP__LAUNCHBROWSER`]: "false",
    [`${name}__AUTH__METHOD`]: "Forms",
    [`${name}__AUTH__REQUIRED`]: "DisabledForLocalAddresses",
    [`${name}__LOG__ANALYTICSENABLED`]: "False",
    [`${name}__LOG__LEVEL`]: "off",
    [`${name}__LOG__CONSOLELEVEL`]: "debug",
  });
  const rootWithCaps = { uid: 0, gid: 0, caps: ["CHOWN", "SETUID", "SETGID"] };

  ns.deployment("init-fs", {
    securityContext: { uid: 1000, gid: 1000 },
    volumes: {
      data,
      scripts: { configMap: scripts.metadata.name },
    },
  }).addContainer("init-fs", {
    image: toolbox,
    cmd: ["bash"],
    args: ["/scripts/init-data.sh"],
    env: { DATA_DIR: initialized.dir, INITIALIZED_FILE: initialized.file },
    volumeMounts: {
      scripts: "/scripts",
      data: "/data",
    },
  });

  const addWaitForDataInitContainer = (workload: Workload) => {
    workload.addVolume("wfdi-scripts", { configMap: scripts.metadata.name });
    workload.addVolume("wfdi-data", data);
    workload.addInitContainer("wait-for-data-init", {
      image: toolbox,
      cmd: ["bash"],
      args: ["/scripts/wait-for-data-init.sh"],
      env: { INITIALIZED_FILE: initialized.file, TIMEOUT: "30" },
      volumeMounts: {
        "wfdi-scripts": "/scripts",
        "wfdi-data": "/data",
      },
    });
  };

  const addVpnSidecar = (
    workload: Workload,
    opts: {
      firewallInputPorts: number[];
      portForwarding?: { upCommand: string; downCommand: string };
    },
  ) => {
    workload.addVolume("gt-tun", { hostPath: { path: "/dev/net/tun" } });
    workload.addVolume("gt-state", {
      ephemeral: { size: "1Gi" },
    });
    workload.addVolume("gt-scripts", { configMap: scripts.metadata.name });

    const env: Env = {
      DNS_UPSTREAM_RESOLVER_TYPE: "plain",
      FIREWALL_OUTBOUND_SUBNETS: "10.244.0.0/16",
      FIREWALL_INPUT_PORTS: opts.firewallInputPorts.join(","),
      SERVER_COUNTRIES: secrets.key("vpn-server-countries"),
      SERVER_CITIES: secrets.key("vpn-server-cities"),
      TZ: h.timezone,
      VPN_SERVICE_PROVIDER: "protonvpn",
      VPN_TYPE: "wireguard",
      WIREGUARD_MTU: "1360",
      WIREGUARD_PERSISTENT_KEEPALIVE_INTERVAL: "5s",
      WIREGUARD_PRIVATE_KEY: secrets.key("vpn-wireguard-private-key"),
      // for the scripts that run in the container (clear-ip-rules.sh, run-speed-check.sh)
      ROUTING_TABLE: vpn.table,
      SPEED_CHECK_URL: "https://proof.ovh.net/files/100Mb.dat",
      SPEED_CHECK_BYTES: "20971520",
      SPEED_CHECK_SECONDS: "10",
    };

    if (opts.portForwarding) {
      env.PORT_FORWARD_ONLY = "yes";
      env.VPN_PORT_FORWARDING = "on";
      env.VPN_PORT_FORWARDING_UP_COMMAND = opts.portForwarding.upCommand;
      env.VPN_PORT_FORWARDING_DOWN_COMMAND = opts.portForwarding.downCommand;
    }

    workload.addContainer("gluetun", {
      image: "ghcr.io/qdm12/gluetun:v3.41.3",
      securityContext: {
        uid: 0,
        gid: 0,
        caps: ["CHOWN", "DAC_OVERRIDE", "NET_ADMIN", "NET_RAW"],
      },
      env,
      postStart: ["/bin/sh", "/scripts/clear-ip-rules.sh"],
      volumeMounts: {
        "gt-tun": "/dev/net/tun",
        "gt-state": "/tmp/gluetun",
        "gt-scripts": "/scripts",
      },
      liveness: {
        exec: { command: ["/bin/sh", "/scripts/run-speed-check.sh"] },
        initialDelaySeconds: 120,
        periodSeconds: 600,
        timeoutSeconds: 30,
        failureThreshold: 3,
      },
    });

    workload.addVolume("mss-clamp-scripts", {
      configMap: scripts.metadata.name,
    });
    workload.addContainer("mss-clamp", {
      image: "ghcr.io/qdm12/gluetun:v3.41.3",
      securityContext: {
        uid: 0,
        gid: 0,
        caps: ["NET_ADMIN"],
      },
      cmd: ["/bin/sh"],
      args: ["/scripts/mss-clamp.sh"],
      env: {
        ROUTING_TABLE: vpn.table,
        VPN_INTERFACE: vpn.interface,
        MSS: vpn.mss,
      },
      volumeMounts: {
        "mss-clamp-scripts": "/scripts",
      },
    });
  };

  const sonarr = ns
    .statefulSet("sonarr", {
      securityContext: rootWithCaps,
      volumes: {
        config: { pvc: { size: "512Mi", storageClass: "replicated" } },
        data,
        generated: { pvc: { size: "256Mi", storageClass: "replicated" } },
      },
    })
    .addContainer("sonarr", {
      image: "ghcr.io/linuxserver/sonarr:4.0.20",
      containerPorts: { web: 8989 },
      env: { ...linuxserver, ...arr("SONARR") },
      volumeMounts: {
        data: "/data",
        config: "/config",
        generated: { "/config/MediaCover": "./MediaCover" },
      },
      ...h.probes({ http: { path: "/ping", port: 8989 } }),
    });
  addWaitForDataInitContainer(sonarr);
  sonarr.service({ web: 8989 });
  sonarr.volumeBackup("config", linuxserverFiles);
  sonarr.vpa();

  const radarr = ns
    .statefulSet("radarr", {
      securityContext: rootWithCaps,
      volumes: {
        config: { pvc: { size: "256Mi", storageClass: "replicated" } },
        data,
        generated: { pvc: { size: "512Mi", storageClass: "replicated" } },
      },
    })
    .addContainer("radarr", {
      image: "ghcr.io/linuxserver/radarr:7.0.3",
      containerPorts: { web: 7878 },
      env: { ...linuxserver, ...arr("RADARR") },
      volumeMounts: {
        data: "/data",
        config: "/config",
        generated: { "/config/MediaCover": "./MediaCover" },
      },
      ...h.probes({ http: { path: "/ping", port: 7878 } }),
    });
  addWaitForDataInitContainer(radarr);
  radarr.service({ web: 7878 });
  radarr.volumeBackup("config", linuxserverFiles);
  radarr.vpa();

  const prowlarr = ns
    .statefulSet("prowlarr", {
      securityContext: rootWithCaps,
      volumes: {
        config: { pvc: { size: "256Mi", storageClass: "replicated" } },
      },
    })
    .addContainer("prowlarr", {
      image: "ghcr.io/linuxserver/prowlarr:3.1.0",
      containerPorts: { web: 9696 },
      env: { ...linuxserver, ...arr("PROWLARR") },
      volumeMounts: { config: "/config" },
      ...h.probes({ http: { path: "/ping", port: 9696 } }),
    });
  prowlarr.service({ web: 9696 });
  prowlarr.volumeBackup("config", linuxserverFiles);
  prowlarr.vpa();

  const profilarr = ns
    .statefulSet("profilarr", {
      securityContext: { uid: 1000, gid: 1000 },
      volumes: {
        config: { pvc: { size: "512Mi", storageClass: "replicated" } },
      },
    })
    .addContainer("profilarr", {
      image: "ghcr.io/dictionarry-hub/profilarr:2.3.1",
      containerPorts: { web: 6868 },
      env: { ...linuxserver, AUTH: "off" },
      volumeMounts: { config: "/config" },
      ...h.probes({ http: { path: "/api/v1/health", port: 6868 } }),
    });
  profilarr.volumeBackup("config");

  const maintainerr = ns
    .statefulSet("maintainerr", {
      securityContext: { uid: 1000, gid: 1000 },
      volumes: {
        config: { pvc: { size: "256Mi", storageClass: "replicated" } },
      },
    })
    .addContainer("maintainerr", {
      image: "ghcr.io/maintainerr/maintainerr:3.34.0",
      containerPorts: { web: 6246 },
      env: { TZ: h.timezone },
      volumeMounts: { config: "/opt/data" },
      ...h.probes(
        { http: { path: "/api/health/live", port: 6246 } },
        { ready: { http: { path: "/api/health/ready", port: 6246 } } },
      ),
    });
  maintainerr.volumeBackup("config");
  maintainerr.vpa();

  const seerr = ns
    .statefulSet("seerr", {
      volumes: {
        config: { pvc: { size: "256Mi", storageClass: "replicated" } },
      },
    })
    .addContainer("seerr", {
      image: "ghcr.io/seerr-team/seerr:v3.5.2",
      containerPorts: { web: 5055 },
      env: { TZ: h.timezone },
      volumeMounts: { config: "/app/config" },
      ...h.probes({ http: { path: "/api/v1/status", port: 5055 } }),
    });
  const seerrService = seerr.service({ web: 5055 });
  seerr.volumeBackup("config");
  seerr.vpa();

  const jellyfin = ns
    .statefulSet("jellyfin", {
      securityContext: rootWithCaps,
      volumes: {
        // Jellyfin 10.11+ refuses to start with less than 2GiB free on its data folder.
        config: { pvc: { size: "4Gi", storageClass: "replicated" } },
        data,
        cache: { ephemeral: { size: "50Gi" } },
        generated: { pvc: { size: "20Gi", storageClass: "replicated" } },
      },
    })
    .addContainer("jellyfin", {
      image: "ghcr.io/linuxserver/jellyfin:10.11.11",
      containerPorts: { web: 8096 },
      env: linuxserver,
      resources: {
        limits: { "gpu.intel.com/i915": "1" },
        requests: { "gpu.intel.com/i915": "1" },
      },
      volumeMounts: {
        config: "/config",
        data: "/data",
        cache: {
          "/config/cache": "./cache",
          "/config/data/transcodes": "./transcodes",
        },
        generated: {
          "/config/data/metadata": "./metadata",
          "/config/data/data/trickplay": "./trickplay",
          "/config/data/data/subtitles": "./subtitles",
          "/config/data/data/attachments": "./attachments",
        },
      },
      ...h.probes({ http: { path: "/health", port: 8096 } }),
    });
  addWaitForDataInitContainer(jellyfin);
  const jellyfinService = jellyfin.service({ web: 8096 });
  jellyfin.volumeBackup("config", linuxserverFiles);
  jellyfin.vpa();

  const sabnzbd = ns
    .statefulSet("sabnzbd", {
      securityContext: rootWithCaps,
      volumes: {
        config: { pvc: { size: "256Mi", storageClass: "replicated" } },
        data,
      },
      dnsConfig: { ndots: 1 },
    })
    .addContainer("sabnzbd", {
      image: "ghcr.io/linuxserver/sabnzbd:5.1.3-ls285",
      containerPorts: { web: 8080 },
      env: linuxserver,
      volumeMounts: { config: "/config", data: "/data" },
      securityContext: {
        ...rootWithCaps,
        caps: [...rootWithCaps.caps, "DAC_READ_SEARCH"],
      },
      ...h.probes({ http: { path: "/api?mode=version", port: 8080 } }),
    });
  addVpnSidecar(sabnzbd, { firewallInputPorts: [8080] });
  addWaitForDataInitContainer(sabnzbd);
  sabnzbd.service({ web: 8080 });
  sabnzbd.volumeBackup("config", linuxserverFiles);
  sabnzbd.vpa();

  // unpackerr watches the usenet downloads of an app, and deletes the whole download (archives
  // included) once the app has imported it or dropped it from its queue
  const unpack = (name: "sonarr" | "radarr", port: number): Env => {
    const prefix = `UN_${name.toUpperCase()}_0`;
    return {
      [`${prefix}_URL`]: `http://${name}:${port}`,
      [`${prefix}_API_KEY`]: secrets.key(`${name}-api-key` as const),
      [`${prefix}_PATHS_0`]: "/data/usenet/complete",
      [`${prefix}_PROTOCOLS`]: "usenet,UsenetDownloadProtocol",
      [`${prefix}_DELETE_ORIG`]: "true",
    };
  };
  const unpackerr = ns
    .deployment("unpackerr", {
      securityContext: { uid: 1000, gid: 1000 },
      volumes: { data, config: { memory: { sizeLimit: "64Mi" } } },
    })
    .addContainer("unpackerr", {
      image: "golift/unpackerr:v1.1.1",
      containerPorts: { web: 5656 },
      env: {
        TZ: h.timezone,
        UN_WEBSERVER_UI_PASSWORD: "noauth",
        ...unpack("sonarr", 8989),
        ...unpack("radarr", 7878),
      },
      volumeMounts: { data: "/data", config: "/config" },
      ...h.probes({ tcp: { port: 5656 } }),
    });
  addWaitForDataInitContainer(unpackerr);
  unpackerr.vpa();

  const scrape = (
    name: "sonarr" | "radarr" | "prowlarr" | "sabnzbd" | "seerr" | "jellyfin",
    port: number,
  ): Env => ({
    [`${name.toUpperCase()}_URL`]: `http://${name}:${port}`,
    [`${name.toUpperCase()}_API_KEY`]: secrets.key(`${name}-api-key` as const),
  });
  const scraparr = ns
    .deployment("scraparr", { securityContext: { uid: 1000, gid: 1000 } })
    .addContainer("scraparr", {
      image: "ghcr.io/thecfu/scraparr:3.2.1",
      containerPorts: { metrics: 7100 },
      env: {
        ...scrape("sonarr", 8989),
        ...scrape("radarr", 7878),
        ...scrape("prowlarr", 9696),
        ...scrape("sabnzbd", 8080),
        ...scrape("seerr", 5055),
        ...scrape("jellyfin", 8096),
      },
      readiness: { http: { path: "/metrics", port: 7100 }, timeoutSeconds: 5 },
    });
  scraparr.podMonitor("metrics");
  scraparr.vpa();

  const mixin = await ns.jsonnet("main.jsonnet");
  ns.add(...dashboardConfigMaps(h.app, mixin.dashboards));
  ns.add(
    ...prometheusRules("alert", [
      {
        name: "mediarr",
        rules: [
          {
            alert: "GluetunRestartingRepeatedly",
            expr: 'increase(kube_pod_container_status_restarts_total{namespace="mediarr", container="gluetun"}[1h]) >= 2',
            labels: { severity: "warning" },
            annotations: {
              summary: "gluetun in {{ $labels.pod }} keeps restarting",
              description:
                "gluetun in pod {{ $labels.namespace }}/{{ $labels.pod }} restarted {{ $value | humanize }} times in the last hour, most likely from failing liveness checks (vpn speed check).",
            },
          },
          {
            alert: "ArrAppUnreachable",
            expr: "scraparr_services_up == 0",
            for: "15m",
            labels: { severity: "warning" },
            annotations: {
              summary: "scraparr cannot reach {{ $labels.alias }}",
              description:
                "scraparr has been unable to reach {{ $labels.alias }} for 15 minutes, so its metrics and dashboard are stale. The app may be up but unresponsive.",
            },
          },
          {
            alert: "ArrQueueErrors",
            expr: "radarr_queue_error > 0 or sonarr_queue_error > 0",
            for: "1h",
            labels: { severity: "warning" },
            annotations: {
              summary: "{{ $labels.alias }} has queue items in error",
              description:
                "{{ $labels.alias }} has had {{ $value }} queue item(s) in an error state for an hour: a download it cannot import, or one that failed.",
            },
          },
          {
            alert: "ArrQueueWarnings",
            expr: "radarr_queue_warning > 0 or sonarr_queue_warning > 0",
            for: "6h",
            labels: { severity: "warning" },
            annotations: {
              summary: "{{ $labels.alias }} has queue items with warnings",
              description:
                "{{ $labels.alias }} has had queue items in a warning state for 6 hours: typically a completed download it won't import (unextracted archives, or files that don't match the release).",
            },
          },
          {
            alert: "SabnzbdStalled",
            expr: "(sabnzbd_queue_slots > 0) and on (alias) (sabnzbd_queue_speed_bytes == 0) and on (alias) (sabnzbd_queue_paused == 0)",
            for: "2h",
            labels: { severity: "warning" },
            annotations: {
              summary: "sabnzbd has a queue but is not downloading",
              description:
                "sabnzbd has had items queued, and is not paused, but has downloaded nothing for two hours. Check the vpn and the usenet provider.",
            },
          },
          {
            alert: "ProwlarrNoIndexers",
            expr: "sum(prowlarr_indexer_enabled_total) < 1",
            for: "30m",
            labels: { severity: "warning" },
            annotations: {
              summary: "prowlarr has no enabled indexers",
              description:
                "Prowlarr has had no enabled indexers for 30 minutes, so sonarr and radarr cannot search.",
            },
          },
        ],
      },
      nasShareAlerts("mediarr", "media"),
    ]),
  );

  ns.httpRoute("friends", "discover.fiola.dev").match(seerrService, 5055);
  ns.httpRoute("friends", "watch.fiola.dev").match(
    jellyfinService,
    8096,
    {},
    {
      path: "^/Items/[^/]+/Download$",
      pathType: "RegularExpression",
      timeout: "0s",
    },
  );
};

export const network: NetworkFunction = (n) => {
  const jellyfin = n.subject("mediarr-jellyfin", pod("jellyfin", "mediarr"));
  const maintainerr = n.subject(
    "mediarr-maintainerr",
    pod("maintainerr", "mediarr"),
  );
  const profilarr = n.subject("mediarr-profilarr", pod("profilarr", "mediarr"));
  const prowlarr = n.subject("mediarr-prowlarr", pod("prowlarr", "mediarr"));
  const radarr = n.subject("mediarr-radarr", pod("radarr", "mediarr"));
  const sabnzbd = n.subject("mediarr-sabnzbd", pod("sabnzbd", "mediarr"));
  const scraparr = n.subject("mediarr-scraparr", pod("scraparr", "mediarr"));
  const seerr = n.subject("mediarr-seerr", pod("seerr", "mediarr"));
  const sonarr = n.subject("mediarr-sonarr", pod("sonarr", "mediarr"));
  const unpackerr = n.subject("mediarr-unpackerr", pod("unpackerr", "mediarr"));

  jellyfin
    .to(dns("*.mirror.jellyfin.org"), tcp(443))
    .to(dns("repo.jellyfin.org"), tcp(443))
    .to(dns("api.themoviedb.org"), tcp(443))
    .to(dns("image.tmdb.org"), tcp(443))
    .to(dns("m.media-amazon.com"), tcp(443))
    .to(dns("www.omdbapi.com"), tcp(443))
    .to(dns("raw.githubusercontent.com"), tcp(443));
  n.host.to(jellyfin, tcp(8096));
  n.ref("gateway-friends").to(jellyfin, tcp(8096));

  maintainerr
    .to(radarr, tcp(7878))
    .to(seerr, tcp(5055))
    .to(sonarr, tcp(8989))
    .to(jellyfin, tcp(8096))
    .to(dns("api.themoviedb.org"), tcp(443));
  n.host.to(maintainerr, tcp(6246));

  profilarr
    .to(radarr, tcp(7878))
    .to(sonarr, tcp(8989))
    .to(dns("github.com"), tcp(443))
    .to(dns("api.github.com"), tcp(443))
    .to(dns("raw.githubusercontent.com"), tcp(443))
    .to(dns("release-assets.githubusercontent.com"), tcp(443));
  n.host.to(profilarr, tcp(6868));

  prowlarr
    .to(radarr, tcp(7878))
    .to(sabnzbd, tcp(8080))
    .to(sonarr, tcp(8989))
    // needs access to all indexers
    .to(cidrs("0.0.0.0/0"), tcp(80, 443));
  n.host.to(prowlarr, tcp(9696));

  radarr
    .to(prowlarr, tcp(9696))
    .to(sabnzbd, tcp(8080))
    // needs access to usenet indexers and metadata endpoints
    .to(cidrs("0.0.0.0/0"), tcp(80, 443));
  n.host.to(radarr, tcp(7878));

  sabnzbd
    // needs access to general VPNs (and VPN healthchecks)
    .to(cidrs("0.0.0.0/0"), udp(51820))
    .to(cidrs("0.0.0.0/0"), icmpv4(3));
  n.host.to(sabnzbd, tcp(8080));

  scraparr
    .to(jellyfin, tcp(8096))
    .to(prowlarr, tcp(9696))
    .to(radarr, tcp(7878))
    .to(sabnzbd, tcp(8080))
    .to(seerr, tcp(5055))
    .to(sonarr, tcp(8989));
  n.host.to(scraparr, tcp(7100));
  n.ref("prometheus").to(scraparr, tcp(7100));

  seerr
    .to(jellyfin, tcp(8096))
    .to(radarr, tcp(7878))
    .to(sonarr, tcp(8989))
    .to(dns("api.themoviedb.org"), tcp(443))
    .to(dns("api.github.com"), tcp(443))
    .to(dns("raw.githubusercontent.com"), tcp(443))
    .to(dns("api.radarr.video"), tcp(443))
    .to(dns("api4.thetvdb.com"), tcp(443))
    // rotten tomatoes ratings
    .to(dns("79frdp12pn-dsn.algolia.net"), tcp(443));
  n.host.to(seerr, tcp(5055));
  n.ref("gateway-friends").to(seerr, tcp(5055));

  sonarr
    .to(prowlarr, tcp(9696))
    .to(sabnzbd, tcp(8080))
    // needs access to usenet indexers and metadata endpoints
    .to(cidrs("0.0.0.0/0"), tcp(80, 443));
  n.host.to(sonarr, tcp(8989));

  unpackerr.to(sonarr, tcp(8989)).to(radarr, tcp(7878));
  n.host.to(unpackerr, tcp(5656));
};
