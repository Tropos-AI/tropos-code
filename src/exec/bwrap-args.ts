// src/exec/bwrap-args.ts — the bubblewrap arguments for a confined chat command on Linux, kept at macOS parity.
//
// Later mounts cover earlier ones: a fresh namespace with only inet networking, the whole system read-only, host
// services masked, temp writable, secrets hidden, the cache and the default project reopened, the project writable,
// then the read-only protections inside it. A protected path that exists is bound read-only onto itself (still
// readable, so the chat's own git works); one that doesn't is covered by an empty read-only placeholder so it can't
// be created. `commondir` is the exception (an empty one breaks git), and git dirs a command creates can't be bound
// in advance: the backend checks both after each command (git-integrity.ts).
//
// Residuals: `--share-net` keeps the host's network namespace, so abstract Unix sockets (no path to mask) stay
// reachable; and a project at `~` makes the host caches under it writable through the project bind.
import { lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isInside } from "../paths";
import { ConfinementError, requireLinkedGitDirsOutsideWritable, type ConfinementPaths } from "./confinement-paths";
import { findNestedGitDirs } from "./git-integrity";

/** Host services a chat must not reach: the per-user runtime dir (ssh/gpg agents, session bus), Docker, D-Bus. */
export function hostServicePaths(uid: number): string[] {
  return [`/run/user/${uid}`, "/run/docker.sock", "/var/run/docker.sock", "/run/dbus", "/var/run/dbus"];
}

/** The path with every link resolved. Not realpath on the path itself: Bun opens the file for it, which a socket refuses. */
function realPlace(path: string): string {
  for (let hops = 0; hops < 40; hops++) {
    const place = join(realpathSync(dirname(path)), basename(path));
    if (!lstatSync(place).isSymbolicLink()) return place;
    path = resolve(dirname(place), readlinkSync(place));
  }
  throw new ConfinementError(`${path} can't be hidden from the sandbox: too many links.`);
}

/**
 * Masks for the host services that exist: a directory gets an empty tmpfs, a socket or file /dev/null. Each is masked
 * once, at its real path, which hides it under every name: /var/run is a link to /run, and bwrap 0.9 (Ubuntu 24.04)
 * can't mount through it, so no command would start.
 */
export function hostServiceMasks(candidates: readonly string[]): string[] {
  const args: string[] = [];
  const masked = new Set<string>();
  for (const candidate of candidates) {
    let info: ReturnType<typeof statSync>;
    try {
      info = statSync(candidate);
    } catch {
      continue; // absent: nothing to reach
    }
    // Outside the try: a service that exists but can't be resolved must stop the command, not go unmasked.
    const path = realPlace(candidate);
    if (masked.has(path)) continue;
    masked.add(path);
    args.push(...(info.isDirectory() ? ["--tmpfs", path] : ["--ro-bind", "/dev/null", path]));
  }
  return args;
}

export function bwrapArgs(paths: ConfinementPaths, cwd: string): string[] {
  const { project } = paths;
  requireLinkedGitDirsOutsideWritable(paths);
  // Parity with the macOS profile needs real dirs: a linked or file `.git`/`.husky`/`.tropos` (a worktree gitfile, a
  // link a chat could swap) can't be made a read-only mount point, so refuse rather than confine something weaker.
  // A linked worktree's `.git` is a plain file (a pointer into the owner's repo): it is kept read-only in place below.
  requireRealDirOrAbsent(join(project, ".git"), { allowFile: isInside(project, paths.worktreesRoot) && project !== paths.worktreesRoot });
  for (const name of [".husky", ".tropos"]) requireRealDirOrAbsent(join(project, name));

  const args = ["--unshare-all", "--share-net", "--new-session", "--die-with-parent", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"];
  args.push(...hostServiceMasks(hostServicePaths(process.getuid?.() ?? 1000)));

  for (const dir of paths.writable) if (exists(dir)) args.push("--bind", dir, dir);

  const secrets = paths.deniedReads.filter(exists);
  const carveOuts = paths.readCarveOuts.filter((dir) => exists(dir) && dir !== project);
  // What is mounted back inside a hidden folder needs its mount point made before that folder turns read-only.
  const mountedBack = [paths.cacheDir, ...carveOuts, project].filter(exists);
  for (const secret of secrets) args.push(...hide(secret, mountedBack));
  // The cache lives inside the now-hidden ~/.tropos; rebind it writable, and the default project readable.
  if (exists(paths.cacheDir)) args.push("--bind", paths.cacheDir, paths.cacheDir);
  for (const dir of carveOuts) args.push("--ro-bind", dir, dir);

  args.push("--bind", project, project);
  // The project bind brings back what lies beneath it: secrets inside the project (a project at ~) are hidden again,
  // and a cache or workspace nested in a hidden secret is reopened.
  const reopened = secrets.filter((secret) => secret !== project && isInside(secret, project));
  for (const secret of reopened) args.push(...hide(secret, mountedBack));
  if (reopened.length > 0 && isInside(paths.cacheDir, project) && exists(paths.cacheDir)) args.push("--bind", paths.cacheDir, paths.cacheDir);
  for (const dir of carveOuts) if (reopened.some((secret) => isInside(dir, secret))) args.push("--ro-bind", dir, dir);
  // Other projects' .env files, after the carve-outs: the default project is usually one of them.
  for (const file of paths.otherProjectSecrets) if (isStatable(file)) args.push(...hide(file));

  // The chief's own files, last among the binds that could bring them back (the project or the workspace carve-out).
  // One that doesn't exist yet is covered by an empty read-only placeholder (like .git below), or a command could create
  // USER.md or memory/ and plant text the chief later loads. Only where the workspace is writable (inside the project):
  // elsewhere it is a read-only bind and nothing can be created.
  for (const own of paths.ownFiles) {
    // A link (dangling or not) can't be masked reliably; refuse, as the docker path does.
    if (isLink(own)) throw new ConfinementError(`${own} is a link; the sandbox won't run until it is replaced by a real file or folder.`);
    if (isStatable(own)) args.push(...hide(own));
    else if (!exists(own) && isInside(own, project)) args.push(...protect(own, own.endsWith(".md") ? "file" : "dir"));
  }

  // A non-owner's session: the workspace's instruction files read-only, and a placeholder where one is missing in a
  // writable workspace, so a command can't plant one for the owner's sessions to load.
  for (const file of paths.instructionFiles) {
    if (isLink(file)) throw new ConfinementError(`${file} is a link; the sandbox won't run until it is replaced by a real file.`);
    if (exists(file)) args.push("--ro-bind", file, file);
    else if (isInside(file, project)) args.push(...protect(file, "file"));
  }

  // `.git` as a mount point can't be renamed (EBUSY): `mv .git g2; write g2/hooks/x; mv g2 .git` fails.
  for (const [i, git] of paths.gitDirs.entries()) {
    if (!isRealDir(git)) {
      // No `.git` at all: an empty read-only one, so `git init` (and planting hooks with it) fails as on macOS.
      if (i === 0 && !exists(git)) args.push(...protect(git, "dir"));
      // A worktree's gitfile stays readable but can't be pointed somewhere else.
      else if (i === 0) args.push("--ro-bind", git, git);
      continue;
    }
    args.push("--bind", git, git);
    for (const dir of [git, ...findNestedGitDirs(git).gitDirs]) {
      args.push(...protect(join(dir, "hooks"), "dir"), ...protect(join(dir, "config"), "file"), ...protect(join(dir, "config.worktree"), "file"));
      const commondir = join(dir, "commondir");
      if (exists(commondir)) args.push("--ro-bind", commondir, commondir);
    }
  }
  // A worktree's real git dirs lie outside the project (read-only already unless the repo sits in a writable path):
  // their hooks and config stay read-only either way.
  for (const dir of paths.linkedGitDirs) {
    for (const name of ["hooks", "config", "config.worktree", "commondir"]) if (exists(join(dir, name))) args.push("--ro-bind", join(dir, name), join(dir, name));
  }
  for (const husky of paths.husky) args.push(...protect(husky, "dir"));
  // The repo's settings hold its deny rules: the whole `.tropos` read-only, or an empty read-only one if missing.
  args.push(...protect(join(project, ".tropos"), "dir"));
  args.push("--chdir", cwd);
  return args;
}

type Kind = "file" | "dir";

/** Hide a secret: an empty read-only tmpfs over a dir (but for the mount points inside it), /dev/null over a file. */
function hide(path: string, mountedBack: readonly string[] = []): string[] {
  if (!statSync(path).isDirectory()) return ["--ro-bind", "/dev/null", path];
  const mountPoints = mountedBack.filter((dir) => dir !== path && isInside(dir, path)).flatMap((dir) => ["--dir", dir]);
  return ["--tmpfs", path, ...mountPoints, "--remount-ro", path];
}

/** Read-only: an existing path onto itself; a missing one as an empty placeholder (bwrap creates the mount point). */
function protect(path: string, kind: Kind): string[] {
  if (exists(path)) return ["--ro-bind", path, path];
  return kind === "dir" ? ["--tmpfs", path, "--remount-ro", path] : ["--ro-bind", "/dev/null", path];
}

function requireRealDirOrAbsent(path: string, opts: { allowFile?: boolean } = {}): void {
  let info: ReturnType<typeof lstatSync>;
  try {
    info = lstatSync(path);
  } catch {
    return; // absent is fine: a read-only placeholder covers it
  }
  if (info.isSymbolicLink() || !(info.isDirectory() || (opts.allowFile && info.isFile()))) {
    throw new ConfinementError(`${path} can't be confined: it must be a real directory${opts.allowFile ? " or a gitfile" : ""}, not a symlink or other file.`);
  }
}

/** Exists and resolves (a dangling link can't be hidden: there is nothing to mask). */
function isStatable(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function isRealDir(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}
