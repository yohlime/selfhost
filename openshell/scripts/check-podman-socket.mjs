// Minimal host preflight: verify the mounted rootless Podman socket is usable
// and supports the Libpod API version used by OpenShell v0.1.11 (v5.0.0).
// Runs inside a throwaway container with the gateway's SELinux label.
const http = require("node:http");

const socketPath = "/run/user/1000/podman/podman.sock";

function getJson(path) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path, method: "GET" }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

(async () => {
  const ping = await getJson("/_ping");
  if (ping.status !== 200) {
    throw new Error(`Podman /_ping returned HTTP ${ping.status}`);
  }
  const info = await getJson("/v5.0.0/libpod/info");
  if (info.status !== 200) {
    throw new Error(`Podman v5.0.0 Libpod API returned HTTP ${info.status}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(info.body);
  } catch {
    throw new Error("Podman /v5.0.0/libpod/info returned invalid JSON");
  }
  const host = parsed.host || parsed.Host || {};
  const security = host.security || host.Security || {};
  const version = host.version || host.Version || {};
  const cgroupVersion = host.cgroupVersion ?? host.cgroup_version ?? "unknown";
  const rootless = security.rootless ?? security.Rootless ?? "unknown";
  const selinux = security.selinuxEnabled ?? security.SELinuxEnabled ?? "unknown";
  console.log(
    `podman-socket ok: ping=${ping.status} libpod_v5=${info.status} ` +
    `version=${version.Version ?? version.version ?? "unknown"} ` +
    `cgroup=${cgroupVersion} rootless=${rootless} selinux=${selinux}`,
  );
})().catch((error) => {
  console.error(`podman-socket check failed: ${error.message}`);
  process.exit(1);
});
