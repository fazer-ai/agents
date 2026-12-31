#!/usr/bin/env python3
# Panel-free deploy of the fazer.ai agents stack (Tier C, the default): Docker Compose projects under
# /opt/fazer-ai on the VPS, behind one Caddy. It also runs beside a proxy that already owns 80/443
# (Coolify's Traefik, or any other), without touching it.
#
#   stack.py probe   --ssh root@HOST                      # read-only: what is there and which --edge fits
#   stack.py docker  --ssh root@HOST                      # install Docker when it is absent
#   stack.py prepare chatwoot --ssh ... --host chatwoot.example.com --edge own [--image IMG]
#   stack.py prepare agents   --ssh ... --host agents.example.com   --edge own [--image IMG]
#   stack.py prepare langfuse --ssh ... --host langfuse.example.com --edge own --email me@example.com \
#                    --keys-out langfuse.json
#   stack.py up      chatwoot --ssh ...                   # start + wait healthy, then the entry point
#   stack.py verify  --ssh ...                            # every host over public HTTPS, certificate checked
#
# `prepare` can be repeated: an existing .env is kept, because its secrets already encrypt or open data.
# Secrets travel on ssh's stdin only and are never printed. Python 3 stdlib only.
import argparse
import base64
import json
import os
import re
import secrets
import shlex
import socket
import ssl
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path

ROOT = "/opt/fazer-ai"
NETWORK = "fazer-ai"
SKILL = Path(__file__).resolve().parent.parent
# service -> (compose template, web service inside it, web port, health path)
SERVICES = {
    "agents": ("docker-compose.prod.yml", "agents", 3000, "/api/health"),
    "chatwoot": ("chatwoot/docker-compose.yml", "chatwoot", 3000, "/api"),
    "langfuse": ("langfuse/docker-compose.yml", "langfuse", 3000, "/api/public/health"),
}
# Services besides the web one whose check only passes once the web one has created the schema.
AFTER_SCHEMA = {"chatwoot": ("sidekiq",)}
# The first Docker Compose that reads the template. An older one refuses the whole file, so it is checked
# before a working compose on the server is replaced.
MIN_COMPOSE = {"langfuse": "2.23.1"}
EDGES = ("own", "coolify", "host")
HOST_RE = re.compile(r"^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$")
IMAGE_RE = re.compile(r"^[a-z0-9][A-Za-z0-9./_:@-]*$")
EMAIL_RE = re.compile(r"^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$")


def out(obj, code=0):
    print(json.dumps(obj, ensure_ascii=False))
    sys.exit(code)


def fail(msg, **extra):
    out({"ok": False, "error": msg, **extra}, code=1)


def split_ssh_opts(opts, _nt=None):
    # Kept in sync with remote.py: POSIX shlex would eat the backslashes of a Windows key path.
    nt = (os.name == "nt") if _nt is None else _nt
    if not opts:
        return []
    if nt:
        toks = shlex.split(opts, posix=False)
        return [t[1:-1] if len(t) >= 2 and t[0] == t[-1] and t[0] in "\"'" else t for t in toks]
    return shlex.split(opts)


def ssh(args, script, stream=False, timeout=None):
    argv = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=12", "-o", "StrictHostKeyChecking=accept-new",
            *split_ssh_opts(args.ssh_opts), args.ssh, "sudo -n -- bash -s" if args.sudo else "bash -s"]
    data = ("set -eu\n" + script).encode("utf-8")
    try:
        if stream:
            return subprocess.run(argv, input=data, timeout=timeout), ""
        p = subprocess.run(argv, input=data, capture_output=True, timeout=timeout)
        return p, p.stdout.decode("utf-8", "replace")
    except FileNotFoundError:
        fail("ssh not found on PATH")
    except subprocess.TimeoutExpired:
        fail("ssh timed out")


def run(args, script, what, timeout=180):
    p, text = ssh(args, script, timeout=timeout)
    if p.returncode:
        fail(f"{what} failed", exit_code=p.returncode, stderr=p.stderr.decode("utf-8", "replace")[-800:])
    return text


# ─── probe ───────────────────────────────────────────────────────────────────────────────────────

PROBE = r"""
kv(){ printf '%s\t%s\n' "$1" "$2"; }
kv mem_available_mb "$(free -m 2>/dev/null | awk '/^Mem/{print $7}')"
kv disk_free_gb "$(df -Pk / | awk 'NR==2{print int($4/1048576)}')"
kv cpus "$(nproc 2>/dev/null || true)"
for p in 80 443; do
  if ss -Hltn "sport = :$p" 2>/dev/null | grep -q .; then kv "port_$p" busy; else kv "port_$p" free; fi
done
for f in /opt/fazer-ai/*/host; do [ -f "$f" ] && kv "prepared_$(basename "$(dirname "$f")")" "$(cat "$f")"; done
[ -f /opt/fazer-ai/edge/mode ] && kv edge_mode "$(cat /opt/fazer-ai/edge/mode)"
command -v docker >/dev/null 2>&1 || { kv docker absent; exit 0; }
v="$(docker version --format '{{.Server.Version}}' 2>/dev/null)" || v=not_running
kv docker "$v"
kv compose "$(docker compose version --short 2>/dev/null || echo absent)"
docker ps --format '{{.Names}}	{{.Image}}	{{.Ports}}' 2>/dev/null | while IFS="$(printf '\t')" read -r n i p; do
  case "$p" in *:80-\>*|*:443-\>*) kv port_owner "$n $i";; esac
  case "$i" in *portainer/portainer*) kv portainer "$n";; esac
done
if docker inspect coolify >/dev/null 2>&1; then
  kv coolify_image "$(docker inspect coolify --format '{{.Config.Image}}')"
  kv coolify_health "$(docker inspect coolify --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}')"
  if docker inspect coolify-proxy >/dev/null 2>&1; then
    kv proxy_image "$(docker inspect coolify-proxy --format '{{.Config.Image}}')"
    kv proxy_state "$(docker inspect coolify-proxy --format '{{.State.Status}}')"
    kv proxy_args "$(docker inspect coolify-proxy --format '{{join .Args " "}}')"
    kv proxy_networks "$(docker inspect coolify-proxy --format '{{range $k,$v := .NetworkSettings.Networks}}{{$k}} {{end}}')"
  fi
fi
"""


def decide(f):
    """The facts of the probe -> which entry point fits, and why. Pure, so it is tested without a server."""
    coolify = None
    if f.get("coolify_image"):
        image, args = f.get("proxy_image", ""), f.get("proxy_args", "")
        routable = (
            f.get("proxy_state") == "running"
            and "traefik" in image
            and "--providers.docker=true" in args
            and "certificatesresolvers.letsencrypt." in args
            and "--entrypoints.http.address=:80" in args.lower()
            and "--entrypoints.https.address=:443" in args.lower()
            and "coolify" in f.get("proxy_networks", "").split()
        )
        coolify = {
            "version": f["coolify_image"].rsplit(":", 1)[-1],
            "healthy": f.get("coolify_health") in ("healthy", "running"),
            "proxy": image or None,
            "can_share_proxy": routable,
        }
    busy = [p for p in ("80", "443") if f.get(f"port_{p}") == "busy"]
    down = coolify and f.get("proxy_state") != "running"
    if f.get("edge_mode"):
        edge, why = f["edge_mode"], "this server already has the fazer.ai entry point in this mode"
    elif coolify and coolify["can_share_proxy"]:
        edge, why = "coolify", "Coolify's proxy owns 80/443 and can route to our entry point"
    elif f.get("docker") == "not_running":
        edge, why = None, "Docker is stopped, or this user cannot reach it (--sudo): what it runs is unknown"
    elif down and not busy:
        # Stopping the proxy in Coolify removes its container, so a missing one is not a sign that nobody needs
        # the ports. Taking them would keep the sites it serves offline.
        edge, why = None, "Coolify's proxy is stopped: start it and probe again, or ask the user before taking 80/443"
    elif busy:
        edge, why = "host", "another proxy owns port " + "/".join(busy) + ": it has to forward our domains"
    else:
        edge, why = "own", "80 and 443 are free"
    return {"edge": edge, "why": why, "coolify": coolify, "portainer": bool(f.get("portainer"))}


def cmd_probe(args):
    facts, owners = {}, []
    for line in run(args, PROBE, "probe").splitlines():
        key, _, value = line.partition("\t")
        if key == "port_owner":
            owners.append(value)
        elif value.strip():
            facts[key] = value.strip()
    d = decide(facts)
    out({"ok": True, **d, "port_owners": owners, "facts": {k: v for k, v in facts.items() if k != "proxy_args"}})


def cmd_docker(args):
    p, _ = ssh(args, "docker compose version >/dev/null 2>&1 && docker info >/dev/null 2>&1 && "
                     "{ echo 'Docker already installed'; exit 0; }\n"
                     "command -v docker >/dev/null 2>&1 && { echo 'Docker is installed but broken or without the "
                     "compose plugin: fix it before going on' >&2; exit 1; }\n"
                     "curl -fsSL https://get.docker.com -o /tmp/get-docker.sh\nsh /tmp/get-docker.sh </dev/null\n"
                     "rm -f /tmp/get-docker.sh\ndocker compose version\n", stream=True)
    sys.exit(p.returncode)


# ─── prepare ─────────────────────────────────────────────────────────────────────────────────────

def hexs(n):
    return secrets.token_hex(n)


def env_agents(host, args):
    pg, app = hexs(24), hexs(24)
    db = "fazerai_agents_db"
    runtime = f"postgres://fazerai_app:{app}@postgres:5432/{db}"
    return {
        "PUBLIC_URL": f"https://{host}", "CORS_ORIGIN": f"https://{host}", "LOG_LEVEL": "info",
        "SETUP_TOKEN_REQUIRED": "false", "DATABASE_NAME": db, "POSTGRES_USER": "postgres",
        "POSTGRES_PASSWORD": pg, "JWT_SECRET": hexs(32), "ENCRYPTION_KEY": hexs(32),
        "MIGRATION_DATABASE_URL": f"postgres://postgres:{pg}@postgres:5432/{db}",
        "DATABASE_URL": runtime, "LANGGRAPH_DATABASE_URL": runtime,
        "TRUST_PROXY": "true",
    }


def env_chatwoot(host, args):
    return {
        "CHATWOOT_URL": f"https://{host}", "CHATWOOT_LOCALE": "pt_BR", "POSTGRES_DB": "chatwoot_production",
        "POSTGRES_USER": "chatwoot", "POSTGRES_PASSWORD": hexs(24), "SECRET_KEY_BASE": hexs(64),
        "REDIS_PASSWORD": hexs(24),
    }


def env_langfuse(host, args):
    return {
        "LANGFUSE_PUBLIC_URL": f"https://{host}",
        "LANGFUSE_SALT": hexs(32), "LANGFUSE_ENCRYPTION_KEY": hexs(32), "LANGFUSE_NEXTAUTH_SECRET": hexs(32),
        "POSTGRES_DB": "langfuse", "POSTGRES_USER": "langfuse", "POSTGRES_PASSWORD": hexs(24),
        "CLICKHOUSE_DB": "default", "CLICKHOUSE_USER": "clickhouse", "CLICKHOUSE_PASSWORD": hexs(24),
        "REDIS_PASSWORD": hexs(24), "MINIO_ROOT_USER": "langfuse-minio", "MINIO_ROOT_PASSWORD": hexs(24),
        "AUTH_DISABLE_SIGNUP": "true",
        "LANGFUSE_INIT_USER_EMAIL": args.email, "LANGFUSE_INIT_USER_NAME": "Admin",
        # Langfuse asks for a non-alphanumeric character in a password.
        "LANGFUSE_INIT_USER_PASSWORD": f"{secrets.token_urlsafe(15).replace('_', 'x').replace('-', 'y')}-9",
        "LANGFUSE_INIT_ORG_ID": f"org-{hexs(8)}", "LANGFUSE_INIT_ORG_NAME": "fazer.ai agents",
        "LANGFUSE_INIT_PROJECT_ID": f"proj-{hexs(8)}", "LANGFUSE_INIT_PROJECT_NAME": "fazer.ai agents",
        "LANGFUSE_INIT_PROJECT_PUBLIC_KEY": f"pk-lf-{hexs(16)}",
        "LANGFUSE_INIT_PROJECT_SECRET_KEY": f"sk-lf-{hexs(16)}",
    }


ENVS = {"agents": env_agents, "chatwoot": env_chatwoot, "langfuse": env_langfuse}
IMAGE_VAR = {"agents": "AGENTS_IMAGE", "chatwoot": "CHATWOOT_IMAGE"}
PORT_VAR = {"agents": "APP_PORT", "chatwoot": "CHATWOOT_PORT", "langfuse": "LANGFUSE_PORT"}


def template(rel):
    # The published skill carries the app's compose files under templates/; in the repo they live at the root.
    for path in (SKILL / "templates" / rel, SKILL.parents[2] / rel):
        if path.is_file():
            return path.read_text(encoding="utf-8")
    fail(f"template {rel} not found")


LOCAL = ("# Changes of this install to the compose files go here: prepare rewrites the other two, never this one.\n"
         "services: {}\n")


def override(service):
    web = SERVICES[service][1]
    # `name` makes a plain `docker compose` run in the directory reach this project, not a new one with empty
    # volumes. `up --wait` gives up at the first `unhealthy`, so the migrations of a first boot get a grace period.
    waiting = "".join(f"  {name}:\n    healthcheck:\n      start_period: 10m\n" for name in AFTER_SCHEMA.get(service, ()))
    return (f"name: fazer-ai-{service}\nservices:\n  {web}:\n    healthcheck:\n      start_period: 10m\n"
            f"    networks:\n      default:\n      {NETWORK}:\n"
            f"        aliases:\n          - fazer-ai-{service}\n"
            f"{waiting}"
            f"networks:\n  {NETWORK}:\n    external: true\n")


def caddyfile(mode, hosts, email):
    """`hosts` is {service: hostname}. Behind another proxy Caddy speaks HTTP and trusts only private peers."""
    head = []
    if mode == "own":
        if email:
            head.append(f"\temail {email}")
    else:
        head += ["\tauto_https off", "\tservers {", "\t\ttrusted_proxies static private_ranges", "\t}"]
    text = "{\n" + "\n".join(head) + "\n}\n" if head else ""
    for service, host in sorted(hosts.items()):
        site = host if mode == "own" else f"http://{host}"
        text += f"{site} {{\n\treverse_proxy fazer-ai-{service}:{SERVICES[service][2]}\n}}\n"
    return text


def edge_override(mode, hosts, port):
    return "name: fazer-ai-edge\n" + edge_services(mode, hosts, port)


def edge_services(mode, hosts, port):
    if mode == "own":
        return "services:\n  edge:\n    ports:\n      - '80:80'\n      - '443:443'\n      - '443:443/udp'\n"
    if mode == "host":
        return f"services:\n  edge:\n    ports:\n      - '127.0.0.1:{port}:80'\n"
    labels = ["traefik.enable=true", "traefik.docker.network=coolify",
              "traefik.http.services.fazer-ai-edge.loadbalancer.server.port=80",
              "traefik.http.middlewares.fazer-ai-https.redirectscheme.scheme=https"]
    # One router per host: a single certificate for all would fail whole when one domain does not resolve.
    for service, host in sorted(hosts.items()):
        r = f"traefik.http.routers.fazer-ai-{service}"
        labels += [f"{r}.rule=Host(`{host}`)", f"{r}.entrypoints=https", f"{r}.tls.certresolver=letsencrypt",
                   f"{r}.service=fazer-ai-edge",
                   f"{r}-http.rule=Host(`{host}`)", f"{r}-http.entrypoints=http",
                   f"{r}-http.middlewares=fazer-ai-https", f"{r}-http.service=fazer-ai-edge"]
    body = "".join(f"      - '{label}'\n" for label in labels)
    return (f"services:\n  edge:\n    networks:\n      - {NETWORK}\n      - coolify\n    labels:\n{body}"
            "networks:\n  coolify:\n    external: true\n")


def put(path, content, keep=False, mode="644"):
    data = base64.b64encode(content.encode("utf-8")).decode("ascii")
    guard = f"[ -e {path} ] || " if keep else ""
    return (f"{guard}{{ umask 077; printf %s '{data}' | base64 -d > {path}.new; chmod {mode} {path}.new; "
            f"mv {path}.new {path}; }}\n")


def read_state(args):
    text = run(args, f"for d in {ROOT}/*/; do [ -f \"$d/host\" ] && printf '%s\\t%s\\n' \"$(basename \"$d\")\" "
                     f"\"$(cat \"$d/host\")\"; done\n"
                     f"for f in mode port email; do [ -f {ROOT}/edge/$f ] && printf '@%s\\t%s\\n' $f "
                     f"\"$(cat {ROOT}/edge/$f)\"; done\n"
                     f"[ -f {ROOT}/langfuse/.env ] && sed -n 's/^LANGFUSE_INIT_USER_EMAIL=/@operator\\t/p' "
                     f"{ROOT}/langfuse/.env; true\n", "reading the install")
    pairs = dict(line.split("\t", 1) for line in text.splitlines() if "\t" in line)
    hosts = {k: v for k, v in pairs.items() if k in SERVICES}
    return hosts, pairs


def cmd_prepare(args):
    service, host = args.service, args.host.lower()
    if not HOST_RE.match(host):
        fail(f"invalid --host {args.host!r}")
    if args.image and not IMAGE_RE.match(args.image):
        fail("invalid --image")
    if args.image and service not in IMAGE_VAR:
        fail("--image is only for agents and chatwoot")
    for mail in (args.email, args.acme_email):
        if mail and not EMAIL_RE.match(mail):
            fail(f"invalid e-mail {mail!r}")
    if service == "langfuse" and not (args.email and args.keys_out):
        fail("langfuse needs --email (the operator's) and --keys-out")
    hosts, state = read_state(args)
    current = state.get("@mode")
    if current and current != args.edge:
        fail(f"the entry point of this server is in mode {current!r}, not {args.edge!r}",
             hint="changing it moves who answers 80/443: remove /opt/fazer-ai/edge/mode only on purpose, "
                  "then prepare agents again, since its .env counts the proxies in front")
    if hosts.get(service) not in (None, host):
        fail(f"{service} was prepared for {hosts[service]}; its .env carries that address")
    operator = state.get("@operator")
    if service == "langfuse" and operator not in (None, args.email):
        fail(f"langfuse was prepared for the login {operator}; its .env carries that e-mail",
             hint="before the first `up`, delete /opt/fazer-ai/langfuse/.env and prepare again; after it, the login "
                  "exists in Langfuse and is changed there")
    taken = [s for s, h in hosts.items() if h == host and s != service]
    if taken:
        fail(f"{host} already belongs to {taken[0]}")
    hosts[service] = host
    port = args.edge_port or int(state.get("@port") or 8088)
    email = args.acme_email or state.get("@email", "")

    env = ENVS[service](host, args)
    # An empty host port on loopback: Docker picks a free one, so nothing collides and nothing is public.
    env[PORT_VAR[service]] = "127.0.0.1:"
    # What a repeated prepare still rewrites in a kept .env.
    moves = {IMAGE_VAR[service]: args.image} if args.image else {}
    if service == "agents":
        # The count of proxies in front of the app (docs/deploy.md): our Caddy, plus the one before it.
        env["TRUSTED_PROXY_HOPS"] = moves["TRUSTED_PROXY_HOPS"] = "1" if args.edge == "own" else "2"
    # Compose reads this from the .env, so a plain `docker compose` here sees the operator's own file as well.
    env["COMPOSE_FILE"] = "docker-compose.yml:docker-compose.override.yml:docker-compose.local.yml"
    envfile = "".join(f"{k}={v}\n" for k, v in env.items())
    d, e = f"{ROOT}/{service}", f"{ROOT}/edge"
    script = ""
    if service in MIN_COMPOSE:
        need = MIN_COMPOSE[service]
        script += (f"v=$(docker compose version --short 2>/dev/null || true); v=${{v#v}}\n"
                   f"if [ -n \"$v\" ] && [ \"$(printf '%s\\n' {need} \"$v\" | sort -V | head -n 1)\" != {need} ]; then\n"
                   f"  echo \"{service} needs Docker Compose {need} or newer and this server has $v: update the "
                   f"docker-compose-plugin package and prepare again. Nothing was changed.\" >&2; exit 1\nfi\n")
    script += f"umask 022; mkdir -p {d} {e}; umask 077\nhad=no; [ -e {d}/.env ] && had=yes\n"
    script += put(f"{d}/.env", envfile, keep=True, mode="600")
    for var, value in moves.items():
        script += (f"{{ grep -v '^{var}=' {d}/.env || true; echo '{var}={value}'; }} > {d}/.env.new\n"
                   f"chmod 600 {d}/.env.new; mv {d}/.env.new {d}/.env\n")
    script += put(f"{d}/docker-compose.yml", template(SERVICES[service][0]))
    script += put(f"{d}/docker-compose.override.yml", override(service))
    script += put(f"{d}/docker-compose.local.yml", LOCAL, keep=True)
    script += put(f"{d}/host", host)
    script += put(f"{e}/docker-compose.yml", template("edge/docker-compose.yml"))
    script += put(f"{e}/docker-compose.override.yml", edge_override(args.edge, hosts, port))
    # Written in place: the container has this file bind-mounted, and a new inode would never reach it.
    caddy = base64.b64encode(caddyfile(args.edge, hosts, email).encode()).decode()
    script += f"printf %s '{caddy}' | base64 -d > {e}/Caddyfile\nchmod 644 {e}/Caddyfile\n"
    script += put(f"{e}/mode", args.edge) + put(f"{e}/port", str(port))
    if email:
        script += put(f"{e}/email", email)
    script += f"docker network inspect {NETWORK} >/dev/null 2>&1 || docker network create {NETWORK} >/dev/null\n"
    script += f"cd {d} && docker compose config -q\ncd {e} && docker compose config -q\necho \"had=$had\"\n"
    kept = "had=yes" in run(args, script, f"preparing {service}")
    if service == "langfuse":
        write_langfuse_keys(args, d)
    out({"ok": True, "service": service, "url": f"https://{host}", "dir": d, "edge": args.edge,
         "env": "kept" if kept else "created", **({"keys_file": args.keys_out} if service == "langfuse" else {})})


def write_langfuse_keys(args, d):
    # Read back from the server: on a repeated prepare the kept .env is the truth, not what was generated now.
    text = run(args, f"grep '^LANGFUSE_INIT_\\|^LANGFUSE_PUBLIC_URL' {d}/.env\n", "reading the Langfuse keys")
    e = dict(line.split("=", 1) for line in text.splitlines() if "=" in line)
    fd = os.open(args.keys_out, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump({"publicKey": e["LANGFUSE_INIT_PROJECT_PUBLIC_KEY"],
                   "secretKey": e["LANGFUSE_INIT_PROJECT_SECRET_KEY"], "baseUrl": e["LANGFUSE_PUBLIC_URL"],
                   "email": e["LANGFUSE_INIT_USER_EMAIL"], "password": e["LANGFUSE_INIT_USER_PASSWORD"]}, f)
    os.chmod(args.keys_out, 0o600)


# ─── up, status, verify ──────────────────────────────────────────────────────────────────────────

def cmd_up(args):
    d = f"{ROOT}/{args.service}"
    p, _ = ssh(args, f"[ -f {d}/.env ] || {{ echo 'run prepare {args.service} first' >&2; exit 2; }}\n"
                     # No `compose pull`: it would move shared tags (redis:alpine, postgres:17-alpine) that
                     # other stacks of this machine run on. `up` pulls what is missing, and our own images
                     # always (their pull_policy).
                     f"cd {d}\ndocker compose -p fazer-ai-{args.service} up -d --quiet-pull --wait "
                     f"--wait-timeout {args.wait}\n"
                     f"cd {ROOT}/edge\ndocker compose -p fazer-ai-edge up -d --wait --wait-timeout 120\n"
                     "docker compose -p fazer-ai-edge exec -T edge caddy reload --config /etc/caddy/Caddyfile "
                     "--adapter caddyfile </dev/null\n"
                     f"echo '{args.service} is up'\n", stream=True)
    sys.exit(p.returncode)


def cmd_status(args):
    text = run(args, "docker ps -a --filter name=^fazer-ai- --format '{{.Names}}\t{{.Status}}\t{{.Ports}}'\n", "status")
    out({"ok": True, "containers": [dict(zip(("name", "status", "ports"), line.split("\t")))
                                    for line in text.splitlines()]})


def check(host, path):
    try:
        with urllib.request.urlopen(f"https://{host}{path}", timeout=15) as r:
            return {"ok": r.status == 200, "http": r.status}
    except urllib.error.HTTPError as err:
        return {"ok": False, "http": err.code}
    except (urllib.error.URLError, ssl.SSLError, socket.timeout, OSError) as err:
        return {"ok": False, "error": str(getattr(err, "reason", err))[:200]}


def cmd_verify(args):
    hosts, _ = read_state(args)
    if not hosts:
        fail("nothing prepared on this server")
    res = {s: {"host": h, **check(h, SERVICES[s][3])} for s, h in hosts.items()}
    good = all(r["ok"] for r in res.values())
    out({"ok": good, "services": res}, code=0 if good else 1)


def build_parser():
    parser = argparse.ArgumentParser(prog="stack.py", description="fazer.ai agents on Docker Compose, without a panel.")
    sub = parser.add_subparsers(dest="cmd", required=True)
    cmds = {"probe": cmd_probe, "docker": cmd_docker, "prepare": cmd_prepare, "up": cmd_up,
            "status": cmd_status, "verify": cmd_verify}
    for name, fn in cmds.items():
        p = sub.add_parser(name)
        if name in ("prepare", "up"):
            p.add_argument("service", choices=sorted(SERVICES))
        p.add_argument("--ssh", required=True, metavar="USER@HOST")
        p.add_argument("--ssh-opts", default="")
        p.add_argument("--sudo", action="store_true", help="the ssh user is not root")
        if name == "prepare":
            p.add_argument("--host", required=True, help="public hostname of the service")
            p.add_argument("--edge", required=True, choices=EDGES, help="what `probe` recommended")
            p.add_argument("--image", default="", help="image for agents or chatwoot (default: the public one)")
            p.add_argument("--email", default="", help="langfuse: login of the operator")
            p.add_argument("--keys-out", default="", help="langfuse: local 0600 file for the keys and the login")
            p.add_argument("--acme-email", default="")
            p.add_argument("--edge-port", type=int, default=None,
                           help="--edge host: loopback port of the entry point (default: the saved one, or 8088)")
        if name == "up":
            p.add_argument("--wait", type=int, default=900)
        p.set_defaults(fn=fn)
    return parser


def main():
    args = build_parser().parse_args()
    args.fn(args)


if __name__ == "__main__":
    main()
