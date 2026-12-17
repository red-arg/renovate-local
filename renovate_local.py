#!/usr/bin/env python3
"""Run Renovate against a local Git repository, with no Git host.

Renovate only writes changes through a Git host's API; it has no setting that commits to a
local repository. This script stands in for the host: it answers the few API calls Renovate
makes (as a Gitea-style host) and tells Renovate to clone from, and push to, your local
repository. The result is new local branches named renovate/..., each holding a commit with
the version edits. Nothing leaves your machine and no pull request is created.

UNSUPPORTED WORKAROUND. It depends on how Renovate talks to Gitea today.
Tested with Renovate 45.39.1 on Linux only.

Usage:
  renovate-local --rules targets.json [--repo PATH] [--base BRANCH] [--group NAME]
                 [--config extra.json] [--renovate "npx --yes renovate"] [--expose-env]

  (Without installing: python renovate_local.py --rules targets.json ...)

targets.json maps package name to the exact target version, for example:
  {"org.apache.commons:commons-text": "1.10.0", "Newtonsoft.Json": "13.0.1", "urllib3": "2.0.7"}

Things to know:
  * Renovate reads the committed tip of the base branch. Uncommitted changes are ignored.
  * Renovate owns branches that start with renovate/. Later runs may update or delete them.
  * A renovate/ branch that is checked out in this repository cannot be updated by the push.
  * --config merges extra Renovate settings, such as registryUrls for an internal mirror.
"""
import argparse
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

OWNER = "local"
BOT = {"id": 1, "login": "renovate-local", "username": "renovate-local",
       "full_name": "Renovate Local", "email": "renovate-local@example.com"}


def installed_version():
    try:
        from importlib.metadata import version
        return version("renovate-local")
    except Exception:  # running the file directly, not installed as a package
        return "(not installed as a package)"


def git(repo, *args):
    done = subprocess.run(["git", "-C", str(repo), *args], capture_output=True, text=True)
    if done.returncode != 0:
        raise SystemExit(f"git {' '.join(args)} failed: {done.stderr.strip()}")
    return done.stdout.strip()


def renovate_branches(repo):
    out = git(repo, "for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads/renovate/")
    return dict(line.split(" ", 1) for line in out.splitlines() if line)


def make_handler(repo_json, calls, pull_requests):
    base = f"/api/v1/repos/{repo_json['full_name']}"

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def _send(self, code, body):
            data = json.dumps(body).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def _payload(self):
            size = int(self.headers.get("Content-Length") or 0)
            try:
                return json.loads(self.rfile.read(size) or b"{}") if size else {}
            except ValueError:
                return {}

        def do_GET(self):
            path = self.path.split("?")[0].rstrip("/")
            if path == "/api/v1/version":
                code, body = 200, {"version": "1.22.3"}
            elif path == "/api/v1/user":
                code, body = 200, BOT
            elif path == base:
                code, body = 200, repo_json
            elif path == base + "/pulls":
                code, body = 200, pull_requests
            elif path in (base + "/labels", f"/api/v1/orgs/{OWNER}/labels", base + "/issues"):
                code, body = 200, []
            elif re.fullmatch(re.escape(base) + r"/commits/.+/statuses", path):
                code, body = 200, []  # no build status, so Renovate never opens a pull request
            else:
                code, body = 404, {"message": "not found"}
            calls.append(f"{code} GET {path}")
            self._send(code, body)

        def do_POST(self):
            path = self.path.split("?")[0].rstrip("/")
            payload = self._payload()
            body = {}
            if path == base + "/pulls":  # only reached if Renovate insists, e.g. after a lock-file error
                body = {"number": len(pull_requests) + 1, "state": "open", "title": payload.get("title"),
                        "body": payload.get("body"), "mergeable": True, "merged": False, "labels": [],
                        "created_at": "2000-01-01T00:00:00Z", "updated_at": "2000-01-01T00:00:00Z",
                        "closed_at": None, "user": BOT, "base": {"ref": payload.get("base")},
                        "head": {"label": payload.get("head"), "ref": payload.get("head"),
                                 "sha": "0" * 40, "repo": repo_json}}
                pull_requests.append(body)
            calls.append(f"201 {self.command} {path}")
            self._send(201, body)

        do_PATCH = do_POST
        do_PUT = do_POST

        def do_DELETE(self):
            calls.append(f"204 DELETE {self.path}")
            self.send_response(204)
            self.end_headers()

    return Handler


def to_package_rules(targets, group):
    rules = [{"matchPackageNames": ["*"], "enabled": False}]
    for name, version in targets.items():
        exact = re.sub(r"([.^$*+?()\[\]{}|\\/])", r"\\\1", str(version))
        rule = {"matchPackageNames": [name], "enabled": True, "allowedVersions": f"/^{exact}$/"}
        if group:
            rule["groupName"] = group
        rules.append(rule)
    return rules


def main():
    ap = argparse.ArgumentParser(prog="renovate-local",
                                 description="Run Renovate against a local Git repository without a Git host.")
    ap.add_argument("--version", action="version", version=f"%(prog)s {installed_version()}")
    ap.add_argument("--rules", required=True, help="JSON file mapping package name to exact target version")
    ap.add_argument("--repo", default=".", help="path to the local Git repository (default: current directory)")
    ap.add_argument("--base", help="branch to start from (default: the branch that is checked out)")
    ap.add_argument("--group", help="put every bump into one branch with this name")
    ap.add_argument("--config", help="JSON file with extra Renovate settings to merge in")
    ap.add_argument("--renovate", help='command that starts Renovate (default: "renovate", else "npx --yes renovate")')
    ap.add_argument("--author", default="Renovate Local <renovate-local@example.com>", help="author of the commits")
    ap.add_argument("--expose-env", action="store_true",
                    help="pass your whole environment to uv, Poetry and other tools Renovate starts (proxy and CA settings)")
    ap.add_argument("--keep", action="store_true", help="keep the temporary work folder for inspection")
    args = ap.parse_args()

    repo = Path(git(args.repo, "rev-parse", "--show-toplevel")).resolve()
    base = args.base or git(repo, "rev-parse", "--abbrev-ref", "HEAD")
    if base == "HEAD":
        raise SystemExit("No branch is checked out. Pass --base BRANCH.")
    git(repo, "rev-parse", "--verify", f"refs/heads/{base}")
    if git(repo, "status", "--porcelain"):
        print("note: uncommitted changes are ignored; Renovate works from the committed tip of", base)
    with open(args.rules, encoding="utf-8") as fh:
        targets = json.load(fh)

    repo_json = {
        "id": 1, "name": repo.name, "full_name": f"{OWNER}/{repo.name}",
        "owner": {"id": 2, "login": OWNER, "username": OWNER},
        "archived": False, "mirror": False, "empty": False, "fork": False, "private": True,
        "default_branch": base, "clone_url": repo.as_uri(), "ssh_url": repo.as_uri(),
        "permissions": {"admin": True, "push": True, "pull": True},
        "allow_merge_commits": True, "allow_rebase": True, "allow_rebase_explicit": True,
        "allow_squash_merge": True, "allow_fast_forward_only_merge": True, "default_merge_style": "merge",
        "has_issues": False, "has_pull_requests": True,
    }
    calls, pull_requests = [], []
    server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(repo_json, calls, pull_requests))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    port = server.server_address[1]

    work = Path(tempfile.mkdtemp(prefix="renovate-local-"))
    config = {
        "platform": "gitea", "endpoint": f"http://127.0.0.1:{port}", "token": "local-run",
        "repositories": [repo_json["full_name"]],
        "onboarding": False, "requireConfig": "optional", "gitAuthor": args.author,
        "baseDir": str(work / "base"), "cacheDir": str(work / "cache"),
        "dependencyDashboard": {"enabled": False}, "prCreation": "status-success",
        "prHourlyLimit": 0, "prConcurrentLimit": 0, "branchConcurrentLimit": 0,
        "separateMajorMinor": False, "rangeStrategy": "bump",
        "packageRules": to_package_rules(targets, args.group),
    }
    if args.config:
        with open(args.config, encoding="utf-8") as fh:
            extra = json.load(fh)
        config["packageRules"] += extra.pop("packageRules", [])
        config.update(extra)
    config_file = work / "config.json"
    config_file.write_text(json.dumps(config, indent=2), encoding="utf-8")

    command = args.renovate or ("renovate" if shutil.which("renovate") else "npx --yes renovate")
    env = dict(os.environ, RENOVATE_CONFIG_FILE=str(config_file))
    env.setdefault("LOG_LEVEL", "info")
    if args.expose_env:
        env["RENOVATE_EXPOSE_ALL_ENV"] = "true"

    before = renovate_branches(repo)
    print(f"Renovate on {repo} (base branch {base}), {len(targets)} target versions")
    if os.name == "nt":
        code = subprocess.run(command, env=env, shell=True).returncode
    else:
        code = subprocess.run(shlex.split(command), env=env).returncode
    server.shutdown()
    after = renovate_branches(repo)

    changed = [b for b in after if before.get(b) != after[b]]
    removed = [b for b in before if b not in after]
    print(f"\nRenovate exit code {code}. Branches created or updated: {len(changed)}")
    for branch in sorted(changed):
        print(f"\n  {branch}: {git(repo, 'log', '-1', '--format=%s', branch)}")
        for line in git(repo, "diff", "--stat", f"{base}...{branch}").splitlines()[:-1]:
            print("    " + line.strip())
    if removed:
        print("\nBranches Renovate removed:", ", ".join(sorted(removed)))
    if pull_requests:
        print(f"\nRenovate tried to open {len(pull_requests)} pull request(s); this usually means a "
              "lock file could not be regenerated. Check the log above.")
    if not changed:
        print("No branch changed. Either the branches are already up to date, or nothing matched: "
              "check package names, target versions and registry access in the log above.")
    else:
        print(f"\nTo use a branch:  git -C {shlex.quote(str(repo))} merge <branch>")
    if args.keep:
        print("Work folder kept:", work)
    else:
        shutil.rmtree(work, ignore_errors=True)
    return code


if __name__ == "__main__":
    sys.exit(main())
