#!/usr/bin/env node
// Run Renovate against a local Git repository, with no Git host.
//
// Renovate only writes changes through a Git host's API; it has no setting that commits to a
// local repository. This command stands in for the host: it answers the few API calls Renovate
// makes (as a Gitea-style host) and tells Renovate to clone from, and push to, your local
// repository. The result is new local branches named renovate/..., each holding a commit with
// the version edits. Nothing leaves your machine and no pull request is created.
//
// UNSUPPORTED WORKAROUND. It depends on how Renovate talks to Gitea today, which is why this
// package pins the exact Renovate version it was tested with. Tested on Linux only.

import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const require = createRequire(import.meta.url);
const self = require('../package.json');
const OWNER = 'local';
const BOT = {
  id: 1, login: 'renovate-local', username: 'renovate-local',
  full_name: 'Renovate Local', email: 'renovate-local@example.com',
};

const HELP = `Usage: renovate-local --rules targets.json [options]

Run Renovate against a local Git repository without a Git host.
Version bumps land as commits on local renovate/... branches.

Options:
  --rules FILE      JSON file mapping package name to exact target version (required)
                    e.g. {"org.apache.commons:commons-text": "1.10.0", "urllib3": "2.0.7"}
  --repo PATH       local Git repository (default: current directory)
  --base BRANCH     branch to start from (default: the branch that is checked out)
  --group NAME      put every bump into one branch with this name
  --config FILE     JSON file with extra Renovate settings to merge in,
                    such as registryUrls for an internal mirror
  --renovate CMD    start a different Renovate instead of the bundled one
  --author "N <e>"  author of the commits
  --expose-env      pass your whole environment to uv, Poetry and other tools
                    Renovate starts (proxy and CA settings)
  --keep            keep the temporary work folder for inspection
  --version         print the version
  --help            show this text

Things to know:
  * Renovate reads the committed tip of the base branch. Uncommitted changes are ignored.
  * Your working files and checked-out branch are not touched. Merge the branch yourself.
  * Renovate owns branches that start with renovate/. Later runs may update or delete them.
  * A renovate/ branch that is checked out in the repository cannot be updated.`;

function fail(message) {
  console.error(message);
  process.exit(2);
}

function git(repo, ...args) {
  try {
    return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (err) {
    return fail(`git ${args.join(' ')} failed: ${String(err.stderr || err.message).trim()}`);
  }
}

function renovateBranches(repo) {
  const out = git(repo, 'for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads/renovate/');
  return new Map(out.split('\n').filter(Boolean).map((line) => line.split(' ')));
}

function bundledRenovate() {
  const pkgPath = require.resolve('renovate/package.json');
  const pkg = require(pkgPath);
  const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin.renovate;
  return { script: join(dirname(pkgPath), bin), version: pkg.version, node: pkg.engines?.node };
}

// True, false, or null when the range is in a form this small check does not understand.
function nodeSatisfies(range) {
  if (!range) return null;
  const mine = process.versions.node.split('.').map(Number);
  const atLeast = (want) => {
    for (let i = 0; i < 3; i += 1) {
      if (mine[i] !== want[i]) return mine[i] > want[i];
    }
    return true;
  };
  let understood = true;
  const ok = range.split('||').some((part) => {
    const m = part.trim().match(/^(\^|>=)\s*(\d+)\.(\d+)\.(\d+)$/);
    if (!m) {
      understood = false;
      return false;
    }
    const want = [Number(m[2]), Number(m[3]), Number(m[4])];
    return m[1] === '^' ? mine[0] === want[0] && atLeast(want) : atLeast(want);
  });
  if (ok) return true;
  return understood ? false : null;
}

function startHost(repoJson, calls, pullRequests) {
  const base = `/api/v1/repos/${repoJson.full_name}`;
  const send = (res, code, body) => {
    const data = JSON.stringify(body);
    res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) });
    res.end(data);
  };
  const server = http.createServer((req, res) => {
    const path = req.url.split('?')[0].replace(/\/+$/, '');
    if (req.method === 'GET') {
      let code = 404;
      let body = { message: 'not found' };
      if (path === '/api/v1/version') [code, body] = [200, { version: '1.22.3' }];
      else if (path === '/api/v1/user') [code, body] = [200, BOT];
      else if (path === base) [code, body] = [200, repoJson];
      else if (path === `${base}/pulls`) [code, body] = [200, pullRequests];
      else if ([`${base}/labels`, `/api/v1/orgs/${OWNER}/labels`, `${base}/issues`].includes(path)) [code, body] = [200, []];
      // no build status, so Renovate never opens a pull request
      else if (path.startsWith(`${base}/commits/`) && path.endsWith('/statuses')) [code, body] = [200, []];
      calls.push(`${code} GET ${path}`);
      send(res, code, body);
      return;
    }
    if (req.method === 'DELETE') {
      calls.push(`204 DELETE ${path}`);
      res.writeHead(204).end();
      return;
    }
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      let payload = {};
      try {
        payload = raw ? JSON.parse(raw) : {};
      } catch {
        payload = {};
      }
      let body = {};
      if (req.method === 'POST' && path === `${base}/pulls`) {
        // only reached if Renovate insists, for example after a lock-file error
        body = {
          number: pullRequests.length + 1, state: 'open', title: payload.title, body: payload.body,
          mergeable: true, merged: false, labels: [], user: BOT,
          created_at: '2000-01-01T00:00:00Z', updated_at: '2000-01-01T00:00:00Z', closed_at: null,
          base: { ref: payload.base },
          head: { label: payload.head, ref: payload.head, sha: '0'.repeat(40), repo: repoJson },
        };
        pullRequests.push(body);
      }
      calls.push(`201 ${req.method} ${path}`);
      send(res, 201, body);
    });
  });
  return new Promise((done) => {
    server.listen(0, '127.0.0.1', () => done(server));
  });
}

function toPackageRules(targets, group) {
  const rules = [{ matchPackageNames: ['*'], enabled: false }];
  for (const [name, version] of Object.entries(targets)) {
    const exact = String(version).replace(/[.^$*+?()[\]{}|\\/]/g, '\\$&');
    const rule = { matchPackageNames: [name], enabled: true, allowedVersions: `/^${exact}$/` };
    if (group) rule.groupName = group;
    rules.push(rule);
  }
  return rules;
}

function readJson(file, what) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    return fail(`Cannot read ${what} ${file}: ${err.message}`);
  }
}

let args;
try {
  args = parseArgs({
    options: {
      rules: { type: 'string' },
      repo: { type: 'string', default: '.' },
      base: { type: 'string' },
      group: { type: 'string' },
      config: { type: 'string' },
      renovate: { type: 'string' },
      author: { type: 'string', default: 'Renovate Local <renovate-local@example.com>' },
      'expose-env': { type: 'boolean', default: false },
      keep: { type: 'boolean', default: false },
      version: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  }).values;
} catch (err) {
  fail(`${err.message}\n\n${HELP}`);
}

const renovate = bundledRenovate();
if (args.help) {
  console.log(HELP);
  process.exit(0);
}
if (args.version) {
  console.log(`renovate-local ${self.version} (bundles Renovate ${renovate.version})`);
  process.exit(0);
}
if (!args.rules) fail(`--rules is required\n\n${HELP}`);
if (!args.renovate && nodeSatisfies(renovate.node) === false) {
  fail(`Renovate ${renovate.version} needs Node.js ${renovate.node}; this is ${process.versions.node}.`);
}

const repo = git(args.repo, 'rev-parse', '--show-toplevel');
const base = args.base || git(repo, 'rev-parse', '--abbrev-ref', 'HEAD');
if (base === 'HEAD') fail('No branch is checked out. Pass --base BRANCH.');
git(repo, 'rev-parse', '--verify', `refs/heads/${base}`);
if (git(repo, 'status', '--porcelain')) {
  console.log(`note: uncommitted changes are ignored; Renovate works from the committed tip of ${base}`);
}
const targets = readJson(args.rules, 'rules file');

const name = basename(repo).replace(/[^A-Za-z0-9._-]/g, '-') || 'repo';
const repoUrl = pathToFileURL(repo).href;
const repoJson = {
  id: 1, name, full_name: `${OWNER}/${name}`,
  owner: { id: 2, login: OWNER, username: OWNER },
  archived: false, mirror: false, empty: false, fork: false, private: true,
  default_branch: base, clone_url: repoUrl, ssh_url: repoUrl,
  permissions: { admin: true, push: true, pull: true },
  allow_merge_commits: true, allow_rebase: true, allow_rebase_explicit: true,
  allow_squash_merge: true, allow_fast_forward_only_merge: true, default_merge_style: 'merge',
  has_issues: false, has_pull_requests: true,
};
const calls = [];
const pullRequests = [];
const server = await startHost(repoJson, calls, pullRequests);
const { port } = server.address();

const work = mkdtempSync(join(tmpdir(), 'renovate-local-'));
const config = {
  platform: 'gitea', endpoint: `http://127.0.0.1:${port}`, token: 'local-run',
  repositories: [repoJson.full_name],
  onboarding: false, requireConfig: 'optional', gitAuthor: args.author,
  baseDir: join(work, 'base'), cacheDir: join(work, 'cache'),
  dependencyDashboard: { enabled: false }, prCreation: 'status-success',
  prHourlyLimit: 0, prConcurrentLimit: 0, branchConcurrentLimit: 0,
  separateMajorMinor: false, rangeStrategy: 'bump',
  packageRules: toPackageRules(targets, args.group),
};
if (args.config) {
  const { packageRules = [], ...rest } = readJson(args.config, 'config file');
  config.packageRules.push(...packageRules);
  Object.assign(config, rest);
}
const configFile = join(work, 'config.json');
writeFileSync(configFile, JSON.stringify(config, null, 2));

const env = { ...process.env, RENOVATE_CONFIG_FILE: configFile };
env.LOG_LEVEL ??= 'info';
if (args['expose-env']) env.RENOVATE_EXPOSE_ALL_ENV = 'true';

const before = renovateBranches(repo);
console.log(`Renovate ${args.renovate ? `(${args.renovate})` : renovate.version} on ${repo} `
  + `(base branch ${base}), ${Object.keys(targets).length} target versions`);
// Renovate must run asynchronously: this process has to keep answering its API calls meanwhile.
const code = await new Promise((done) => {
  const child = args.renovate
    ? spawn(args.renovate, { env, stdio: 'inherit', shell: true })
    : spawn(process.execPath, [renovate.script], { env, stdio: 'inherit' });
  child.on('error', (err) => {
    console.error(`Could not start Renovate: ${err.message}`);
    done(1);
  });
  child.on('exit', (status) => done(status ?? 1));
});
server.close();
server.closeAllConnections();
const after = renovateBranches(repo);

const changed = [...after.keys()].filter((b) => before.get(b) !== after.get(b)).sort();
const removed = [...before.keys()].filter((b) => !after.has(b)).sort();
console.log(`\nRenovate exit code ${code}. Branches created or updated: ${changed.length}`);
for (const branch of changed) {
  console.log(`\n  ${branch}: ${git(repo, 'log', '-1', '--format=%s', branch)}`);
  for (const line of git(repo, 'diff', '--stat', `${base}...${branch}`).split('\n').slice(0, -1)) {
    console.log(`    ${line.trim()}`);
  }
}
if (removed.length) console.log(`\nBranches Renovate removed: ${removed.join(', ')}`);
if (pullRequests.length) {
  console.log(`\nRenovate tried to open ${pullRequests.length} pull request(s); this usually means a `
    + 'lock file could not be regenerated. Check the log above.');
}
if (!changed.length) {
  console.log('No branch changed. Either the branches are already up to date, or nothing matched: '
    + 'check package names, target versions and registry access in the log above.');
} else {
  console.log(`\nTo use a branch:  git -C "${repo}" merge <branch>`);
}
if (args.keep) console.log(`Work folder kept: ${work}`);
else rmSync(work, { recursive: true, force: true });
process.exit(code);
