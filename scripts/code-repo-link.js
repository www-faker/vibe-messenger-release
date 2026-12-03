// Publishes this folder's code to a GitHub repo with the current link at the top of its README.md.
//
// GitHub gets: the code you released/committed (HEAD) + ONE extra commit on top that only writes the link
// section into README.md. Each update replaces that extra commit (force push), so the repo history stays
// "your commits + the latest link". Your local folder, branch and working files are never changed.
//
// Used by scripts/online.js (stage on the PC, release on the Pi) and scripts/release.js.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function makeGit(root, sshKey) {
  return (args, { input, env = {}, raw = false } = {}) =>
    new Promise((resolve, reject) => {
      const p = spawn('git', args, {
        cwd: root,
        stdio: [input == null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          ...(sshKey ? { GIT_SSH_COMMAND: `ssh -i "${sshKey}" -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new` } : {}),
          ...env,
        },
      });
      let out = '';
      let err = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (err += d));
      p.on('error', reject);
      p.on('close', (code) => (code === 0 ? resolve(raw ? out : out.trim()) : reject(new Error(err.trim() || `git ${args[0]} exited with ${code}`))));
      if (input != null) {
        p.stdin.on('error', () => {}); // git may exit before reading everything: its exit code tells us
        p.stdin.end(input);
      }
    });
}

const markers = (block) => [`<!-- ${block}:START -->`, `<!-- ${block}:END -->`];

/** The text between (and including) the markers of `block`, or null. */
export function getBlock(text, block) {
  const [start, end] = markers(block);
  const i = text.indexOf(start);
  const j = text.indexOf(end);
  return i >= 0 && j > i ? text.slice(i, j + end.length) : null;
}

/** Puts `blockText` (with markers) into `text`: replaces the old one, or adds it under the title. */
export function putBlock(text, block, blockText) {
  const old = getBlock(text, block);
  if (old) return text.replace(old, () => blockText);
  if (block !== 'LINK') {
    const main = getBlock(text, 'LINK');
    if (main) return text.replace(main, () => `${main}\n\n${blockText}`);
  }
  return /^# .*\n/.test(text) ? text.replace(/^(# .*\n)/, (t) => `${t}\n${blockText}\n`) : `${blockText}\n\n${text}`;
}

/**
 * repo: "owner/name". sshKey: deploy key path (Raspberry Pi) or empty (PC: uses your normal git/gh login).
 * rewrite(readmeOfThisCode, readmeCurrentlyOnGitHub) -> the README.md to publish.
 */
export async function publishCode({ root, repo, sshKey = '', rewrite, message }) {
  const git = makeGit(root, sshKey);
  const remote = sshKey ? `git@github.com:${repo}.git` : `https://github.com/${repo}.git`;
  const head = await git(['rev-parse', 'HEAD']);
  let onGithub = '';
  try {
    await git(['fetch', '-q', remote, 'main']);
    onGithub = await git(['show', 'FETCH_HEAD:README.md'], { raw: true });
  } catch {
    /* empty repo or no README yet */
  }
  const ours = await git(['show', 'HEAD:README.md'], { raw: true }).catch(() => '# Vibe Messenger\n');
  const blob = await git(['hash-object', '-w', '--stdin'], { input: rewrite(ours, onGithub) });
  const index = path.join(os.tmpdir(), `vm-index-${process.pid}-${Date.now()}`);
  const env = { GIT_INDEX_FILE: index };
  try {
    await git(['read-tree', 'HEAD'], { env });
    await git(['update-index', '--add', '--cacheinfo', `100644,${blob},README.md`], { env });
    const tree = await git(['write-tree'], { env });
    const commit = await git(['-c', 'user.name=Vibe Messenger', '-c', 'user.email=noreply@vibe-messenger.invalid', 'commit-tree', tree, '-p', head, '-m', message]);
    await git(['push', '-q', '--force', remote, `${commit}:refs/heads/main`]);
  } finally {
    fs.rmSync(index, { force: true });
  }
}
