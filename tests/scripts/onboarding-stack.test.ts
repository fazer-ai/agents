import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// scripts/stack.py is the panel-free deploy of the agents-onboarding skill. It is run whole against a
// fake `ssh` that executes the remote script here, with /opt/fazer-ai moved to a temp dir and a fake
// `docker` that records its calls.
const STACK = join(
  import.meta.dir,
  "../../.claude/skills/agents-onboarding/scripts/stack.py",
);

let dir: string;
let root: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "onboarding-stack-"));
  root = join(dir, "opt");
  const bin = (name: string, body: string) => {
    writeFileSync(join(dir, name), `#!/bin/bash\n${body}`);
    chmodSync(join(dir, name), 0o755);
  };
  bin("docker", `echo "$@" >> "${dir}/docker.log"\n`);
  bin("ssh", `sed 's#/opt/fazer-ai#${root}#g' | bash -s\n`);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function python(args: string[]) {
  const proc = Bun.spawn(["python3", "-B", ...args], {
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = await Bun.readableStreamToText(proc.stdout);
  return { code: await proc.exited, out };
}

async function stack(...args: string[]) {
  const { code, out } = await python([STACK, ...args, "--ssh", "root@host"]);
  return { code, out, json: () => JSON.parse(out) };
}

const prepare = (service: string, edge = "own", ...rest: string[]) =>
  stack(
    "prepare",
    service,
    "--host",
    `${service}.example.com`,
    "--edge",
    edge,
    ...rest,
  );

const read = (path: string) => readFileSync(join(root, path), "utf8");
const envOf = (service: string) =>
  Object.fromEntries(
    read(`${service}/.env`)
      .trim()
      .split("\n")
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
  );

async function decide(facts: Record<string, string>) {
  const { out } = await python([
    "-c",
    `import importlib.util,json,sys
s=importlib.util.spec_from_file_location("stack",sys.argv[1]);m=importlib.util.module_from_spec(s);s.loader.exec_module(m)
print(json.dumps(m.decide(json.loads(sys.argv[2]))))`,
    STACK,
    JSON.stringify(facts),
  ]);
  return JSON.parse(out);
}

const COOLIFY = {
  port_80: "busy",
  port_443: "busy",
  coolify_image: "docker.io/coollabsio/coolify:4.7.13",
  coolify_health: "healthy",
  proxy_image: "traefik:v3.6",
  proxy_state: "running",
  proxy_networks: "abc123 coolify",
  proxy_args:
    "--entrypoints.http.address=:80 --entrypoints.https.address=:443 --certificatesresolvers.letsencrypt.acme.httpchallenge=true --providers.docker=true",
};

describe("which entry point fits the server", () => {
  test("a clean server gets our own", async () => {
    const d = await decide({ port_80: "free", port_443: "free" });
    expect(d.edge).toBe("own");
    expect(d.coolify).toBeNull();
  });

  test("Coolify with its Traefik running shares the proxy", async () => {
    const d = await decide(COOLIFY);
    expect(d.edge).toBe("coolify");
    expect(d.coolify).toEqual({
      version: "4.7.13",
      healthy: true,
      proxy: "traefik:v3.6",
      can_share_proxy: true,
    });
  });

  test("a broken Coolify still shares a proxy that works", async () => {
    const d = await decide({ ...COOLIFY, coolify_health: "unhealthy" });
    expect(d.edge).toBe("coolify");
    expect(d.coolify.healthy).toBe(false);
  });

  test.each([
    ["Caddy as its proxy", { proxy_image: "caddy-docker-proxy:2.8" }],
    ["another certificate resolver", { proxy_args: "--providers.docker=true" }],
    ["the proxy off its network", { proxy_networks: "abc123" }],
  ])("Coolify with %s is treated as someone else's proxy", async (_, over) => {
    const d = await decide({ ...COOLIFY, ...over });
    expect(d.edge).toBe("host");
    expect(d.coolify.can_share_proxy).toBe(false);
  });

  test("Coolify with its proxy container gone is asked about, since stopping it removes the container", async () => {
    const { coolify_image, coolify_health } = COOLIFY;
    const d = await decide({
      coolify_image,
      coolify_health,
      port_80: "free",
      port_443: "free",
    });
    expect(d.edge).toBeNull();
  });

  test("Docker out of reach hides what runs there, so no mode is recommended", async () => {
    const free = { port_80: "free", port_443: "free" };
    expect((await decide({ ...free, docker: "not_running" })).edge).toBeNull();
    expect((await decide({ ...free, docker: "absent" })).edge).toBe("own");
  });

  test("Coolify's proxy being stopped does not hand its ports to us", async () => {
    const stopped = { ...COOLIFY, proxy_state: "exited" };
    const free = { port_80: "free", port_443: "free" };
    expect((await decide({ ...stopped, ...free })).edge).toBeNull();
    expect((await decide(stopped)).edge).toBe("host");
  });

  test("the mode already in place wins", async () => {
    const d = await decide({ ...COOLIFY, edge_mode: "host" });
    expect(d.edge).toBe("host");
  });
});

describe("prepare", () => {
  test("the agents env holds the two database roles and trusts the proxies in front", async () => {
    expect((await prepare("agents")).json()).toMatchObject({
      ok: true,
      env: "created",
    });
    const env = envOf("agents");
    expect(env.DATABASE_URL).toStartWith("postgres://fazerai_app:");
    expect(env.LANGGRAPH_DATABASE_URL).toBe(env.DATABASE_URL);
    expect(env.MIGRATION_DATABASE_URL).toStartWith("postgres://postgres:");
    expect(env.ENCRYPTION_KEY).toMatch(/^[0-9a-f]{64}$/);
    expect(env.TRUST_PROXY).toBe("true");
    expect(env.TRUSTED_PROXY_HOPS).toBe("1");
    expect(statSync(join(root, "agents/.env")).mode & 0o777).toBe(0o600);
  });

  test("behind another proxy the app counts both", async () => {
    await prepare("agents", "coolify");
    expect(envOf("agents").TRUSTED_PROXY_HOPS).toBe("2");
    expect(read("edge/Caddyfile")).toContain(
      "trusted_proxies static private_ranges",
    );
  });

  test("no app port leaves loopback", async () => {
    await prepare("agents");
    await prepare("chatwoot");
    await prepare(
      "langfuse",
      "own",
      "--email",
      "me@example.com",
      "--keys-out",
      join(dir, "keys.json"),
    );
    expect(envOf("agents").APP_PORT).toBe("127.0.0.1:");
    expect(envOf("chatwoot").CHATWOOT_PORT).toBe("127.0.0.1:");
    expect(envOf("langfuse").LANGFUSE_PORT).toBe("127.0.0.1:");
  });

  const oldCompose = (version: string) =>
    writeFileSync(
      join(dir, "docker"),
      `#!/bin/bash\n[ "$*" = "compose version --short" ] && echo ${version}\nexit 0\n`,
    );
  const prepareLangfuse = () =>
    prepare(
      "langfuse",
      "own",
      "--email",
      "me@example.com",
      "--keys-out",
      join(dir, "keys.json"),
    );

  test("langfuse on an old Docker Compose is refused before any file changes", async () => {
    await prepareLangfuse();
    writeFileSync(join(root, "langfuse/docker-compose.yml"), "the old one");
    for (const version of ["v2.23.0", "2.9.0"]) {
      oldCompose(version);
      const { code, out } = await prepareLangfuse();
      expect(code).toBe(1);
      expect(out).toContain("needs Docker Compose 2.23.1 or newer");
      expect(read("langfuse/docker-compose.yml")).toBe("the old one");
    }
  });

  test("the first Docker Compose that reads it, or a newer one, goes through", async () => {
    for (const version of ["2.23.1", "v2.23.1-desktop.1", "5.0.0"]) {
      oldCompose(version);
      expect((await prepareLangfuse()).code).toBe(0);
    }
  });

  test("the other services do not ask for that version", async () => {
    oldCompose("2.9.0");
    expect((await prepare("chatwoot")).code).toBe(0);
  });

  test("repeating it keeps the secrets, and only the image moves", async () => {
    await prepare("chatwoot");
    const before = envOf("chatwoot");
    const again = await prepare(
      "chatwoot",
      "own",
      "--image",
      "harbor.fazer.ai/x/chatwoot-pro:latest",
    );
    expect(again.json().env).toBe("kept");
    expect(envOf("chatwoot")).toEqual({
      ...before,
      CHATWOOT_IMAGE: "harbor.fazer.ai/x/chatwoot-pro:latest",
    });
  });

  test("the entry point accumulates the hosts of each service", async () => {
    await prepare("chatwoot");
    await prepare("agents");
    const caddy = read("edge/Caddyfile");
    expect(caddy).toContain(
      "chatwoot.example.com {\n\treverse_proxy fazer-ai-chatwoot:3000",
    );
    expect(caddy).toContain(
      "agents.example.com {\n\treverse_proxy fazer-ai-agents:3000",
    );
  });

  test("beside Coolify only the entry point joins its network, and publishes nothing", async () => {
    await prepare("chatwoot", "coolify");
    await prepare("agents", "coolify");
    const edge = read("edge/docker-compose.override.yml");
    expect(edge).toContain("coolify:\n    external: true");
    expect(edge).not.toContain("ports:");
    expect(edge).toContain("Host(`agents.example.com`)");
    expect(edge).toContain("Host(`chatwoot.example.com`)");
    for (const app of ["agents", "chatwoot"]) {
      expect(read(`${app}/docker-compose.override.yml`)).not.toContain(
        "coolify",
      );
    }
  });

  test("the hop count follows a mode changed on purpose, and the secrets stay", async () => {
    await prepare("agents", "coolify");
    const before = envOf("agents");
    rmSync(join(root, "edge/mode"));
    await prepare("agents", "own");
    expect(envOf("agents")).toEqual({ ...before, TRUSTED_PROXY_HOPS: "1" });
  });

  test("an explicit entry point port wins over the saved one, which is kept otherwise", async () => {
    const published = () => read("edge/docker-compose.override.yml");
    await prepare("agents", "host");
    expect(published()).toContain("127.0.0.1:8088:80");
    await prepare("agents", "host", "--edge-port", "8090");
    expect(published()).toContain("127.0.0.1:8090:80");
    await prepare("agents", "host");
    expect(published()).toContain("127.0.0.1:8090:80");
  });

  test("what the operator adds to the compose survives a repeated prepare", async () => {
    await prepare("chatwoot");
    const local = join(root, "chatwoot/docker-compose.local.yml");
    const mine =
      "services:\n  chatwoot:\n    environment:\n      SAFE_FETCH_ALLOW_PRIVATE_NETWORK: 'true'\n";
    writeFileSync(local, mine);
    await prepare("chatwoot");
    expect(readFileSync(local, "utf8")).toBe(mine);
    expect(envOf("chatwoot").COMPOSE_FILE).toEndWith(
      ":docker-compose.local.yml",
    );
  });

  test("another Langfuse login over a kept env is refused", async () => {
    const as = (email: string) =>
      prepare(
        "langfuse",
        "own",
        "--email",
        email,
        "--keys-out",
        join(dir, "keys.json"),
      );
    await as("typo@example.com");
    const again = await as("me@example.com");
    expect(again.code).toBe(1);
    expect(again.out).toContain("typo@example.com");
    expect(envOf("langfuse").LANGFUSE_INIT_USER_EMAIL).toBe("typo@example.com");
  });

  test("each directory names its project, and a first boot has time to migrate", async () => {
    await prepare("agents");
    const app = read("agents/docker-compose.override.yml");
    expect(app).toStartWith("name: fazer-ai-agents\n");
    expect(app).toContain("start_period: 10m");
    expect(read("edge/docker-compose.override.yml")).toStartWith(
      "name: fazer-ai-edge\n",
    );
  });

  test("what waits for the schema gets the same time, not only the web service", async () => {
    await prepare("chatwoot");
    const { services } = Bun.YAML.parse(
      read("chatwoot/docker-compose.override.yml"),
    ) as {
      services: Record<string, { healthcheck?: { start_period?: string } }>;
    };
    expect(services.chatwoot?.healthcheck?.start_period).toBe("10m");
    expect(services.sidekiq?.healthcheck?.start_period).toBe("10m");
  });

  test("another host or another mode over an install is refused, and nothing is written", async () => {
    await prepare("agents");
    const before = read("edge/Caddyfile");
    const host = await stack(
      "prepare",
      "agents",
      "--host",
      "other.example.com",
      "--edge",
      "own",
    );
    const mode = await prepare("chatwoot", "coolify");
    expect([host.code, mode.code]).toEqual([1, 1]);
    expect(read("edge/Caddyfile")).toBe(before);
    expect(existsSync(join(root, "chatwoot"))).toBe(false);
  });

  test.each(["agents.example.com;reboot", "http://a.example.com", "local"])(
    "the host %p is refused before the server is touched",
    async (host) => {
      const r = await stack(
        "prepare",
        "agents",
        "--host",
        host,
        "--edge",
        "own",
      );
      expect(r.code).toBe(1);
      expect(existsSync(root)).toBe(false);
    },
  );

  test("the Langfuse keys file holds what the server kept, and stdout holds no secret", async () => {
    const keys = join(dir, "keys.json");
    const args = ["--email", "me@example.com", "--keys-out", keys];
    const first = await prepare("langfuse", "own", ...args);
    const saved = JSON.parse(readFileSync(keys, "utf8"));
    await prepare("langfuse", "own", ...args);
    expect(JSON.parse(readFileSync(keys, "utf8"))).toEqual(saved);
    expect(saved.secretKey).toBe(
      envOf("langfuse").LANGFUSE_INIT_PROJECT_SECRET_KEY,
    );
    expect(statSync(keys).mode & 0o777).toBe(0o600);
    expect(first.out).not.toContain(saved.secretKey);
    expect(first.out).not.toContain(saved.password);
  });
});

test("up never pulls the tags other stacks of the server run on", async () => {
  await prepare("agents");
  expect((await stack("up", "agents")).code).toBe(0);
  const calls = readFileSync(join(dir, "docker.log"), "utf8");
  expect(calls).toContain("compose -p fazer-ai-agents up -d");
  expect(calls).not.toMatch(/ pull( |$)/m);
});

test("--sudo logs in to the registry as the user that pulls", async () => {
  writeFileSync(
    join(dir, "ssh"),
    `#!/bin/bash\necho "\${@: -1}" >> "${dir}/ssh.log"\necho Login Succeeded\n`,
  );
  writeFileSync(join(dir, "secret"), "x");
  const login = (...extra: string[]) =>
    python([
      STACK.replace("stack.py", "harbor-login.py"),
      "login",
      "--ssh",
      "me@host",
      "--username",
      "robot$a",
      "--secret-file",
      join(dir, "secret"),
      ...extra,
    ]);
  await login();
  await login("--sudo");
  const [plain, sudo] = readFileSync(join(dir, "ssh.log"), "utf8").split("\n");
  expect(plain).toContain("| docker login");
  expect(sudo).toContain("| sudo -n -- docker login");
});

test("up refuses a service that was not prepared", async () => {
  expect((await stack("up", "agents")).code).toBe(2);
});
