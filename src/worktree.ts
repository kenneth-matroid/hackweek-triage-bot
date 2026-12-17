import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, cp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { WorktreeFn } from './types.ts';

const run = promisify(execFile);
// yarn and compose print a lot; the default 1 MB buffer would fail them.
const opts = { maxBuffer: 256 * 1024 * 1024 };

// The matroid checkout whose stack is running. worktree-compose.sh writes its traefik route into the worktree's main
// repo, and the running traefik only watches this one, so issue worktrees are made from it, not from the clone.
const MAIN_REPO = process.env.MATROID_MAIN_REPO ?? join(homedir(), 'matroid');
const WORKSPACES = ['types', 'common', 'models', 'lib', 'routes'];

// Passes the token to git through its environment, so it is never in .git/config or in a logged command line.
export function gitEnv(token: string) {
  return {
    ...process.env,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.extraheader',
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
  };
}

// Removes each workspace's build. tsc --build never deletes output, so a source file the new commit removed or turned
// into a folder keeps its old .js, and Node loads that file before the folder's index.
export async function clearBuild(clone: string) {
  for (const ws of WORKSPACES) {
    await rm(join(clone, ws, 'dist'), { recursive: true, force: true });
    await rm(join(clone, ws, 'tsconfig.tsbuildinfo'), { force: true });
  }
}

// Installs the clone's dependencies when yarn.lock changes and builds the workspaces when the commit changes, so every
// issue worktree can hardlink node_modules and copy dist from it. What was done is kept in a file beside the clone.
export async function prepareDeps(clone: string, sha: string) {
  const stampFile = `${clone}.deps.json`;
  const lock = createHash('sha256')
    .update(await readFile(join(clone, 'yarn.lock')))
    .digest('hex');
  const stamp = existsSync(stampFile) ? JSON.parse(await readFile(stampFile, 'utf8')) : {};
  const { GITHUB_PAT, GITHUB_TOKEN, ...env } = process.env;
  if (stamp.lock !== lock || !existsSync(join(clone, 'node_modules'))) {
    await run('yarn', ['install', '--frozen-lockfile'], { ...opts, cwd: clone, env });
  }
  if (stamp.lock !== lock || stamp.sha !== sha) {
    await clearBuild(clone);
    await run('yarn', ['compile-ts'], { ...opts, cwd: clone, env });
  }
  await writeFile(stampFile, JSON.stringify({ lock, sha }));
}

// Checks out one issue's worktree from MAIN_REPO at sha and brings its frontend compose stack up, as
// test/system/test_worktree_frontend.sh does. Returns the worktree and a remove function that takes both down.
// beforeUp runs on the worktree just before the stack comes up; the eval uses it to lay today's stack files over an old
// commit.
export function worktrees(clone: string, token: string, beforeUp?: (dir: string) => Promise<void>): WorktreeFn {
  return async (issue, sha) => {
    const slug = `triage-${issue}`;
    const dir = join(MAIN_REPO, '..', `matroid-wt-${slug}`);
    const git = (...args: string[]) => run('git', ['-C', MAIN_REPO, ...args], { ...opts, env: gitEnv(token) });
    // Takes the stack down by its compose project name and deletes its traefik route, which is what
    // worktree-compose.sh down does, without running anything from the worktree: the agent can write there.
    const remove = async () => {
      await run('docker', ['compose', '-p', `matroid-wt-${slug}`, 'down'], opts);
      await rm(join(MAIN_REPO, 'scripts', 'in_a_box', 'traefik', 'dynamic', `wt-${slug}.yml`), { force: true });
      await git('worktree', 'remove', '--force', dir).catch(() => rm(dir, { recursive: true, force: true }));
      await git('worktree', 'prune');
    };
    await remove().catch(() => {}); // left over from a crash
    await git('fetch', 'origin', sha);
    await git('worktree', 'add', '--detach', dir, sha);
    let host: string;
    try {
      // Same commit, so the clone's dependencies fit. The '>' link that postinstall makes cannot be hardlinked, so cp
      // exits non-zero for it; the link is made again below.
      await run('cp', ['-al', join(clone, 'node_modules'), join(dir, 'node_modules')], opts).catch(() => {});
      if (!existsSync(join(dir, 'node_modules', '.bin'))) throw new Error('hardlinking node_modules failed');
      await rm(join(dir, 'node_modules', '>'), { force: true });
      await symlink('../', join(dir, 'node_modules', '>'));
      // A workspace keeps the versions that differ from the root's in its own node_modules (common has msw 2, the root
      // msw 1), so without these a test loads the wrong one.
      for (const ws of await readdir(clone)) {
        if (ws === 'node_modules' || !existsSync(join(clone, ws, 'node_modules')) || !existsSync(join(dir, ws)))
          continue;
        await run('cp', ['-al', join(clone, ws, 'node_modules'), join(dir, ws, 'node_modules')], opts);
      }
      // Copies get a new mtime, so tsc --build sees dist as newer than the sources git just wrote and does not rebuild
      // routes in a nodemon restart loop.
      for (const ws of WORKSPACES) {
        await cp(join(clone, ws, 'dist'), join(dir, ws, 'dist'), { recursive: true });
        await cp(join(clone, ws, 'tsconfig.tsbuildinfo'), join(dir, ws, 'tsconfig.tsbuildinfo'));
      }
      await beforeUp?.(dir);
      // Inherit the running stack's settings; worktree-compose.sh takes the last DNS_NAME, so the appended one wins.
      const mainEnv = await readFile(join(MAIN_REPO, 'local.env'), 'utf8');
      // .test because DNS_NAME is an IP here, and a host ending in a number is an invalid URL to Chromium and to
      // new URL. Nothing resolves the name; curl and the browser map it to 127.0.0.1, and traefik matches ^wt-<slug>\.
      host = `wt-${slug}.${[...mainEnv.matchAll(/^DNS_NAME=(.*)$/gm)].at(-1)?.[1]}.test`;
      await writeFile(join(dir, 'local.env'), mainEnv);
      await appendFile(join(dir, 'local.env'), `\nWT_SLUG=${slug}\nDNS_NAME=${host}\n`);
      await run('./worktree-compose.sh', ['up', '-d'], { ...opts, cwd: dir });
      const curl = (path: string, ...args: string[]) =>
        run('curl', ['-sk', ...args, '--resolve', `${host}:443:127.0.0.1`, `https://${host}${path}`], opts).catch(
          () => ({ stdout: '' }),
        );
      // version.json comes from this worktree's own container, so the slug in it proves the route works. /signin
      // answers 200 only once webpack has compiled, which the browser needs.
      for (let i = 0; ; i++) {
        const { stdout } = await curl('/version.json');
        if (
          stdout.includes(`"worktree": "${slug}"`) &&
          (await curl('/signin', '-o', '/dev/null', '-w', '%{http_code}')).stdout === '200'
        )
          break;
        if (i === 60) throw new Error(`${host} did not serve this worktree's version.json and /signin`);
        await sleep(5000);
      }
      // Both files inline the main stack's secrets and the agent can read the worktree. The running containers
      // already have their settings, and teardown does not need either file.
      await rm(join(dir, 'local.env'));
      await rm(join(dir, '.worktree-compose-generated.yaml'), { force: true });
    } catch (err) {
      await remove().catch(() => {});
      throw err;
    }
    return { dir, url: `https://${host}`, remove };
  };
}
