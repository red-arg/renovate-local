#!/usr/bin/env node
// Run Renovate against a local Git repository, with no Git host.
//
// Renovate only writes changes through a Git host's API; it has no setting that commits to a
// local repository. This command stands in for the host: it answers the few API calls Renovate
// makes (as a Gitea-style host) and tells Renovate to clone from, and push to, your local
// repository. The result is new local branches named renovate/..., each holding a commit with
// the version edits. Nothing leaves your machine and no pull request is created.
//
// After the run it re-reads each result branch and reports, for every target in the rules file,
// whether that version was actually reached.
//
// UNSUPPORTED WORKAROUND. It depends on how Renovate talks to Gitea today, which is why this
// package pins the exact Renovate version it was tested with. Tested on Linux only.

import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, posix } from 'node:path';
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

Exit code:
  0  every target ended at its version, or the project already had a newer one
  1  at least one target was not found, not bumped, or ended at another version,
     or a lock file was not brought up to date
  Any other code comes from Renovate itself.

Things to know:
  * Renovate reads the committed tip of the base branch. Uncommitted changes are ignored.
  * Your working files and checked-out branch are not touched. Merge the branch yourself.
  * Renovate owns branches that start with renovate/. Later runs may update or delete them.
  * A renovate/ branch that is checked out in the repository cannot be updated.
  * Only project files Renovate can read are reported. A package that is also declared in a
    file it cannot read (for example packages.config) is not flagged for that file.`;

function fail(message) {
  console.error(message);
  process.exit(2);
}

const GIT_OUTPUT = { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 }; // file lists of large repositories pass 1 MB
const PLAIN_PATHS = ['-c', 'core.quotePath=false']; // otherwise Git escapes non-ASCII file names

function git(repo, ...args) {
  try {
    return execFileSync('git', ['-C', repo, ...PLAIN_PATHS, ...args], { ...GIT_OUTPUT, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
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

// ------------------------------------------------------------------------ per-target results
const lower = (value) => String(value ?? '').toLowerCase();
const loose = (value) => lower(value).replace(/[-_.]+/g, '-');

function readRepoReport(file) {
  try {
    const report = JSON.parse(readFileSync(file, 'utf8'));
    return Object.values(report.repositories ?? {})[0] ?? null;
  } catch {
    return null;
  }
}

// Every dependency entry Renovate read, keyed so the same entry can be found again on a branch.
function listDeps(repoReport) {
  const deps = new Map();
  for (const [manager, files] of Object.entries(repoReport?.packageFiles ?? {})) {
    for (const file of files) {
      const seen = new Map();
      for (const dep of file.deps ?? []) {
        const name = dep.depName ?? dep.packageName;
        if (!name) continue;
        const n = seen.get(name) ?? 0;
        seen.set(name, n + 1);
        const key = `${file.packageFile}\n${name}\n${n}`;
        const known = deps.get(key);
        if (!known || (!known.lockedVersion && dep.lockedVersion)) {
          deps.set(key, { ...dep, key, name, manager, packageFile: file.packageFile });
        }
      }
    }
  }
  return deps;
}

// The version an entry declares, with a plain "==x" or "[x]" pin unwrapped. Ranges come back unchanged.
function declared(dep) {
  const value = String(dep.currentValue ?? '').trim();
  const m = value.match(/^={1,3}\s*([^,\s]+)$/) ?? value.match(/^\[\s*([^,\s\]]+)\s*\]$/);
  return m ? m[1] : value;
}

// The version an entry actually pins: the locked version when there is a lock file, else the declared one.
const pinned = (dep) => (dep.lockedVersion ? String(dep.lockedVersion) : declared(dep));
const isRange = (value) => /[<>~^*,[\]()!]/.test(value);

// Build-tool commands that failed during the run, and whether Renovate gave up because of one.
function readRunLog(file) {
  const commands = new Map();
  let aborted = false;
  let text = '';
  try {
    // Renovate lowercases the path, which matters when the temp folder has capitals in it.
    text = readFileSync([file, file.toLowerCase()].find((f) => existsSync(f)) ?? file, 'utf8');
  } catch {
    return { commands, aborted };
  }
  for (const line of text.split('\n')) {
    if (line.includes('Lock file error')) aborted = true;
    if (!line.includes('rawExec err')) continue;
    try {
      const entry = JSON.parse(line);
      const reason = String(entry.err?.stderr || entry.err?.message || '').trim().split('\n').filter(Boolean).pop() ?? '';
      if (entry.err?.cmd) commands.set(entry.err.cmd, reason);
    } catch {
      // not a JSON log line
    }
  }
  return { commands, aborted };
}

// True only when `a` is clearly a later release than `b`: the first differing part is numeric
// on both sides and larger, or `a` only adds numeric parts.
function clearlyNewer(a, b) {
  const pa = String(a).split(/[.\-+_]/);
  const pb = String(b).split(/[.\-+_]/);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    if (pa[i] === pb[i]) continue;
    if (pb[i] === undefined) return /^\d+$/.test(pa[i]);
    if (pa[i] === undefined) return false;
    return /^\d+$/.test(pa[i]) && /^\d+$/.test(pb[i]) && Number(pa[i]) > Number(pb[i]);
  }
  return false;
}

// ---- lock files for which Renovate reports no locked version (it does for uv, Poetry and PDM)
// The wrapper reads these itself: once a declaration is at its target, its lock file must not
// still hold an older version of the package. Each reader returns the versions a lock file holds.
const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const fromGradle = (text, name) => [...text.matchAll(new RegExp(`^${escapeRe(name)}:([^=:\\s]+)=`, 'gim'))].map((m) => m[1]);
function fromJson(text, name) {
  const found = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      const version = value?.resolved ?? value?.version;
      if (loose(key) !== loose(name) || typeof version !== 'string') walk(value);
      // NuGet: what a project only receives through another package does not follow a direct reference
      else if (value.type !== 'Transitive') found.push(version.replace(/^==/, ''));
    }
  };
  try {
    walk(JSON.parse(text));
  } catch {
    // an unreadable lock file gives nothing to compare
  }
  return found;
}
const OWN_LOCKS = {
  gradle: { file: 'gradle.lockfile', versions: fromGradle },
  nuget: { file: 'packages.lock.json', versions: fromJson },
  pipenv: { file: 'Pipfile.lock', versions: fromJson },
};

// The lock files that belong to a declaration: next to its project file or below it. A Gradle
// build keeps one per project, anywhere below its (outermost) settings file.
function ownLocks(dep, tracked) {
  const kind = OWN_LOCKS[dep.manager];
  if (!kind) return [];
  let root = posix.dirname(dep.packageFile);
  if (dep.manager === 'gradle') {
    const has = (dir, file) => tracked.has(dir === '.' ? file : `${dir}/${file}`);
    for (let dir = root; ; dir = posix.dirname(dir)) {
      if (has(dir, 'settings.gradle') || has(dir, 'settings.gradle.kts')) root = dir;
      if (dir === '.') break;
    }
  }
  const prefix = root === '.' ? '' : `${root}/`;
  return [...tracked].filter((file) => file.startsWith(prefix) && posix.basename(file) === kind.file);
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

// Lowercase name on purpose: Renovate lowercases the LOG_FILE path it is given.
const work = join(tmpdir(), `renovate-local-${randomBytes(6).toString('hex')}`);
mkdirSync(work, { mode: 0o700 });
const reportFile = join(work, 'report.json');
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
Object.assign(config, { reportType: 'file', reportPath: reportFile }); // needed for the target results
const configFile = join(work, 'config.json');
writeFileSync(configFile, JSON.stringify(config, null, 2));

const env = { ...process.env, RENOVATE_CONFIG_FILE: configFile };
env.LOG_LEVEL ??= 'info';
env.LOG_FILE ??= join(work, 'renovate.log.json'); // read afterwards to find failed build-tool commands
env.LOG_FILE_LEVEL ??= 'debug';
if (args['expose-env']) env.RENOVATE_EXPOSE_ALL_ENV = 'true';

// Renovate must run asynchronously: this process has to keep answering its API calls meanwhile.
function runRenovate(runEnv, { cwd, quiet = false } = {}) {
  return new Promise((done) => {
    const options = { cwd, env: runEnv, stdio: ['inherit', 'pipe', 'pipe'] };
    const child = args.renovate
      ? spawn(args.renovate, { ...options, shell: true })
      : spawn(process.execPath, [renovate.script], options);
    let text = '';
    const forward = (stream, out) => stream.on('data', (chunk) => {
      text += chunk;
      if (!quiet) out.write(chunk);
    });
    forward(child.stdout, process.stdout);
    forward(child.stderr, process.stderr);
    child.on('error', (err) => {
      console.error(`Could not start Renovate: ${err.message}`);
      done({ code: 1, text });
    });
    child.on('close', (status) => done({ code: status ?? 1, text }));
  });
}

// Re-read a result branch with Renovate's own parsers, in a throwaway clone.
async function depsOnBranch(branch, index) {
  const dir = join(work, `verify-${index}`);
  try {
    // the setting is stored in the clone, where Renovate lists the files itself
    execFileSync('git', ['clone', '-q', ...PLAIN_PATHS, '--depth', '1', '--branch', branch, repoUrl, dir], { stdio: 'ignore' });
  } catch {
    return null;
  }
  const {
    platform, endpoint, token, repositories, onboarding, requireConfig, gitAuthor, baseDir, prCreation, ...rest
  } = config;
  const file = join(work, `verify-${index}.config.json`);
  const reportPath = join(work, `verify-${index}.report.json`);
  writeFileSync(file, JSON.stringify({ ...rest, platform: 'local', dryRun: 'extract', reportType: 'file', reportPath }));
  const verifyEnv = { ...env, RENOVATE_CONFIG_FILE: file, LOG_LEVEL: 'warn' };
  delete verifyEnv.LOG_FILE; // keep the main run's log to itself
  await runRenovate(verifyEnv, { cwd: dir, quiet: true });
  const report = readRepoReport(reportPath);
  return report ? listDeps(report) : null;
}

const before = renovateBranches(repo);
console.log(`Renovate ${args.renovate ? `(${args.renovate})` : renovate.version} on ${repo} `
  + `(base branch ${base}), ${Object.keys(targets).length} target versions`);
const main = await runRenovate(env);
server.close();
server.closeAllConnections();
const code = main.code;
const runLog = readRunLog(env.LOG_FILE);
const lockError = runLog.aborted || /Lock file error/i.test(main.text);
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
if (runLog.commands.size) {
  console.log('\nBuild-tool commands that failed, so a lock file may be stale:');
  for (const [command, reason] of runLog.commands) {
    console.log(`  ${command.length > 110 ? `${command.slice(0, 107)}...` : command}`);
    if (reason) console.log(`      ${reason.slice(0, 160)}`);
  }
}
if (lockError) {
  console.log('\nRenovate committed nothing because a lock file could not be refreshed. Check that the build '
    + 'tool for that project is installed. Without --group, other packages are not held back by it.');
}

// ---- what happened to each target
let failures = 0;
const repoReport = readRepoReport(reportFile);
if (!repoReport) {
  console.log('\nRenovate wrote no report, so the result for each target is unknown.');
  failures = 1;
} else {
  const deps = [...listDeps(repoReport).values()];
  const reported = (repoReport.branches ?? []).filter((b) => after.has(b.branchName));
  const touched = new Map();
  const onBranch = new Map();
  for (const [index, b] of reported.entries()) {
    touched.set(b.branchName, new Set(git(repo, 'diff', '-z', '--name-only', `${base}...${b.branchName}`).split('\0')));
    onBranch.set(b.branchName, await depsOnBranch(b.branchName, index));
  }
  const tracked = new Set(git(repo, 'ls-tree', '-r', '-z', '--name-only', base).split('\0'));
  const lockTexts = new Map();
  const lockText = (ref, file) => {
    const key = `${ref}:${file}`;
    if (!lockTexts.has(key)) {
      let text = '';
      try {
        text = execFileSync('git', ['-C', repo, 'show', key], { ...GIT_OUTPUT, stdio: ['ignore', 'pipe', 'ignore'] });
      } catch {
        // not on that branch
      }
      lockTexts.set(key, text);
    }
    return lockTexts.get(key);
  };
  // Lock files of a declaration that still hold a version older than the target.
  const behind = (dep, ref, wanted) => ownLocks(dep, tracked).flatMap((file) => {
    const names = [...new Set([dep.depName, dep.packageName].filter(Boolean))];
    const held = names.flatMap((n) => OWN_LOCKS[dep.manager].versions(lockText(ref, file), n));
    const old = held.find((v) => v !== wanted && !clearlyNewer(v, wanted));
    return old ? [`${file} still has ${old}`] : [];
  });
  const branchFor = (dep) => {
    const byUpgrade = reported.find((b) => (b.upgrades ?? []).some(
      (u) => u.packageFile === dep.packageFile && (u.depName ?? u.packageName) === dep.name,
    ));
    return (byUpgrade ?? reported.find((b) => touched.get(b.branchName).has(dep.packageFile)))?.branchName;
  };

  const results = [];
  for (const [target, version] of Object.entries(targets)) {
    const wanted = String(version);
    const named = deps.filter((d) => [d.packageName, d.depName].some((n) => n && lower(n) === lower(target)));
    // An entry without a version (say, a PackageReference under central package management) has nothing to check.
    const decls = named.filter((d) => d.lockedVersion || String(d.currentValue ?? '').trim());
    const lines = [];
    let ok = decls.length > 0;
    if (!decls.length && named.length) {
      lines.push('declared only without a version; the version is set somewhere Renovate did not read');
    } else if (!decls.length) {
      const near = deps.find((d) => [d.packageName, d.depName].some((n) => n && loose(n) === loose(target)));
      lines.push(near
        ? `not matched: the project files call it "${near.packageName ?? near.depName}"`
        : 'not declared in any project file that Renovate read');
    }
    for (const dep of decls) {
      const branch = branchFor(dep);
      const reread = branch ? onBranch.get(branch) : null;
      const now = reread?.get(dep.key) ?? dep;
      const was = pinned(dep);
      const is = pinned(now);
      let good = false;
      let state;
      if (branch && !reread && dep.updates?.length) {
        good = true;
        state = `${was}, bumped (the branch could not be re-read to confirm)`;
      } else if (is === wanted) {
        good = true;
        state = was === is ? `${was}, already at the target` : `${was} -> ${is}`;
      } else if (now.lockedVersion && now.currentValue !== dep.currentValue && now.lockedVersion === dep.lockedVersion) {
        state = `declared ${now.currentValue}, but the lock file still has ${now.lockedVersion}`;
      } else if (now.lockedVersion && now.lockedVersion !== dep.lockedVersion) {
        state = `${was} -> ${is} in the lock file, not the target (declared ${now.currentValue})`;
      } else if (now.currentValue !== dep.currentValue) {
        state = isRange(declared(now))
          ? `${dep.currentValue} -> ${now.currentValue}, a range and not an exact version`
          : `${was} -> ${is}, not the target`;
      } else if (dep.skipReason === 'disabled') {
        state = `${was}, switched off by Renovate settings in this repository`;
      } else if (dep.skipReason) {
        state = `${was}, cannot be edited here (${dep.skipReason})`;
      } else if (clearlyNewer(was, wanted)) {
        good = true;
        state = `${was}, already newer than the target`;
      } else if (dep.updates?.length) {
        state = `${was}, update was not committed${lockError ? ' (Renovate stopped at the lock-file failure)' : ''}`;
      } else if (isRange(declared(dep)) && !dep.lockedVersion) {
        state = `${dep.currentValue} is a range, so no exact version is set`;
      } else {
        const warning = dep.warnings?.[0]?.message;
        state = `${was}, no update to ${wanted} was offered`
          + (warning ? `: ${warning}` : '; check that this version exists in your registry');
      }
      const stale = good ? behind(dep, branch ?? base, wanted) : [];
      if (stale.length) {
        good = false;
        state += `, but ${stale.join(' and ')}`;
      }
      ok &&= good;
      lines.push(`${dep.packageFile}: ${state}`);
    }
    results.push({ target, wanted, ok, lines });
  }
  failures = results.filter((r) => !r.ok).length;
  console.log(`\nTargets: ${results.length - failures} reached, ${failures} not reached`);
  for (const r of results) {
    console.log(`\n  ${r.ok ? 'ok  ' : 'FAIL'}  ${r.target} -> ${r.wanted}`);
    for (const line of r.lines) console.log(`        ${line}`);
  }
}

if (changed.length) console.log(`\nTo use a branch:  git -C "${repo}" merge <branch>`);
if (args.keep) {
  console.log(`Work folder kept: ${work}`);
} else {
  rmSync(work, { recursive: true, force: true });
  if (work.toLowerCase() !== work) rmSync(work.toLowerCase(), { recursive: true, force: true });
}
process.exit(code !== 0 ? code : Math.min(failures + runLog.commands.size, 1));
