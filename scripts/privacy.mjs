import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isUtf8 } from 'node:buffer';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();
const list = (s) => s.split('\0').filter(Boolean);
const [mode = 'worktree', arg] = process.argv.slice(2);
const termsPath = join(git('rev-parse', '--git-common-dir'), 'privacy-terms');
const terms = existsSync(termsPath) ? readFileSync(termsPath, 'utf8').toLowerCase().split(/\r?\n/).map(s => s.trim()).filter(Boolean) : [];
if (!terms.length && git('config', '--get', '--default=false', '--bool', 'privacy.requireTerms') === 'true') block('local terms missing');
const privateFile = /(^|\/)(data|\.context|\.remember|\.claude|\.playwright-mcp|\.ssh|\.aws)(\/|$)|(^|\/)(\.env(?!\.example$)(\..*)?|\.npmrc|\.netrc|id_rsa|id_ed25519|privacy-terms|todo-tasks\.md|preview-three\.js|topology-preview\.html)$|\.(db(-.*)?|sqlite3?(-.*)?|log(\..*)?|pem|key|p12|pfx)$/i;
const rules = [
  ['home path', /\/(?:Users|home)\/[\w.-]+|[a-z]:\\Users\\[\w.-]+/i],
  ['personal email', /(?<![\w.+-])(?!noreply@github\.com(?![\w.-]))[\w.+-]+@(?!(?:users\.noreply\.github\.com|example\.(?:com|org|net))(?![\w.-]))[\w-]+(?:\.[\w-]+)+/i],
  ['internal hostname', /\b[\w-]{2,}\.(?:lan|internal|local)\b(?![.\/])/i],
  ['private address', /\b(?:10\.\d+|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d+\.\d+\b/],
  ['session link', /claude\.ai\/code\/session_|chatgpt\.com\/(?:share|c)\/[\w-]+/i],
  ['provider token', /\b(?:gh[pousr]_[a-z0-9]{36}|github_pat_[\w]{20,}|sk-[\w-]{20,}|AIza[\w-]{35})/i],
  ['credential', /[?&]token=[\w.-]{8,}|\b(?:ct_token|(?:OPENAI|ANTHROPIC|GEMINI)_API_KEY|GH_TOKEN|GITHUB_TOKEN)\s*=\s*["']?[\w.-]{8,}|:\/\/[^\s/:]+:[^\s/@]+@/i],
];

function block(reason, where = '') {
  console.error(`Privacy gate blocked: ${reason}${where ? ' in ' + where : ''}. Review locally before sharing.`);
  process.exit(1);
}

const inputs = [];
let publication;
function inspect(text, where) {
  const lower = text.toLowerCase();
  if (terms.some(term => lower.includes(term))) block('private term', where);
  for (const [rule, pattern] of rules) {
    const hit = pattern.exec(text);
    if (hit) block(rule, where && `${where}:${text.slice(0, hit.index).split('\n').length}`);
  }
  inputs.push(text);
}

function checkPath(path) {
  if (privateFile.test(path)) block('private file');
  inspect(path, 'filename');
}

function file(path, bytes) {
  if (!isUtf8(bytes) || bytes.includes(0)) block('binary file requires owner review');
  inspect(bytes.toString(), path);
}

// Read exact Git objects. A later edit or deletion cannot hide an earlier version.
const seen = new Set();
function tree(ref) {
  const names = new Map();
  for (const row of list(git('ls-tree', '-rz', ref))) {
    const [mode, type, hash] = row.slice(0, row.indexOf('\t')).split(' ');
    const path = row.slice(row.indexOf('\t') + 1);
    checkPath(path);
    if (type !== 'blob' || mode === '120000') block('link or submodule requires owner review');
    if (!seen.has(hash)) names.set(hash, path);
    seen.add(hash);
  }
  if (!names.size) return;
  const data = execFileSync('git', ['cat-file', '--batch'], { input: [...names.keys()].join('\n') + '\n', maxBuffer: 64 << 20 });
  let offset = 0;
  for (const [id, path] of names) {
    const end = data.indexOf(10, offset);
    const [hash, type, size] = data.toString('ascii', offset, end).split(' ');
    if (hash !== id || type !== 'blob') block('unreadable object');
    offset = end + 1;
    file(path, data.subarray(offset, offset + Number(size)));
    offset += Number(size) + 1;
  }
}

function outgoing(head, exclude) {
  if (git('rev-parse', '--is-shallow-repository') === 'true') block('full history required');
  for (const sha of git('rev-list', head, ...exclude).split('\n').filter(Boolean)) {
    inspect(git('show', '-s', '--format=%an <%ae>%n%cn <%ce>%n%B', sha), 'commit ' + sha.slice(0, 10));
    tree(sha);
  }
}

if (mode === 'worktree') {
  for (const path of list(git('ls-files', '-z', '--cached', '--others', '--exclude-standard'))) {
    checkPath(path);
    if (!lstatSync(path).isFile()) block('link or submodule requires owner review');
    file(path, readFileSync(path));
  }
} else if (mode === 'staged') {
  tree(git('write-tree'));
} else if (mode === 'message') {
  inspect(readFileSync(arg, 'utf8'), 'commit message');
  for (const key of ['GIT_AUTHOR_IDENT', 'GIT_COMMITTER_IDENT']) inspect(git('var', key), 'Git identity');
} else if (mode === 'text') {
  inspect(readFileSync(0, 'utf8'), 'draft');
} else if (mode === 'pr') {
  const draft = readFileSync(0, 'utf8').trim();
  inspect(draft, 'draft');
  const number = process.argv[4];
  if (!['create', 'edit', 'comment'].includes(arg)) block('unknown PR operation');
  if (arg !== 'create' && !/^\d+$/.test(number)) block('PR number required');
  const [title, ...lines] = draft.split(/\r?\n/);
  const body = arg === 'comment' ? draft : lines.join('\n').trim();
  if (!title || !body) block('empty PR title or body');
  const args = ['pr', arg, ...(arg === 'create' ? [] : [number]), ...(arg === 'comment' ? [] : ['--title', title])];
  publication = () => spawnSync('gh', [...args, '--body-file', '-'], { input: body, stdio: ['pipe', 'inherit', 'inherit'] });
} else if (mode === 'push') {
  for (const line of readFileSync(0, 'utf8').split('\n').filter(Boolean)) {
    const [, head, ref, old] = line.split(' ');
    if (/^0+$/.test(head)) continue;
    inspect(ref, 'remote ref');
    if (git('cat-file', '-t', head) !== 'commit') block('non-commit ref requires owner review');
    tree(head);
    outgoing(head, /^0+$/.test(old) ? ['--not', '--remotes=' + arg] : ['^' + old]);
  }
} else if (mode === 'ci') {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const pr = event.pull_request;
  if (pr) inspect([pr.head.ref, pr.title, pr.body].join('\n'), 'pull request');
  const base = pr?.base.sha ?? event.before;
  outgoing(pr?.head.sha ?? event.after, /^0+$/.test(base) ? [] : ['^' + base]);
  tree('HEAD');
} else {
  block('unknown mode');
}

if (inputs.length) {
  const result = spawnSync('gitleaks', ['stdin', '--no-banner', '--redact', '--ignore-gitleaks-allow'], {
    input: inputs.join('\n'), stdio: ['pipe', 'ignore', 'ignore'],
  });
  if (result.status !== 0) block(result.error ? 'Gitleaks unavailable' : 'Gitleaks reported a secret or scan error');
}
console.log('Privacy gate passed');
if (publication) process.exitCode = publication().status ?? 1;
