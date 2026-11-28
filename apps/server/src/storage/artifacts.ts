import fs from "node:fs";
import path from "node:path";

export const deliveryDirectory = "deliverables";
export const artifactRegistryName = "retained-artifacts.json";

type ArtifactCategory = "inputs" | "outputs";
type Artifact = { category: ArtifactCategory; file: string };

function pathParts(relative: string): string[] {
  if (typeof relative !== "string" || /[\\\x00-\x1f:]/u.test(relative)) {
    throw new Error("invalid retained artifact path");
  }
  const parts = relative.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) {
    throw new Error("invalid retained artifact path");
  }
  return parts;
}

function artifactPath(category: ArtifactCategory, relative: string): string[] {
  const parts = pathParts(relative);
  const [workspace] = parts;
  if ((category === "inputs" && workspace !== "inbox") ||
      (category === "outputs" && workspace !== "office" && workspace !== "outbox") ||
      parts.length < 2) {
    throw new Error("retained artifact is outside its workspace");
  }
  return parts;
}

export function artifactRestorePath(member: string): string[] | undefined {
  const [category, ...rest] = member.split("/");
  return category === "inputs" || category === "outputs"
    ? artifactPath(category, rest.join("/"))
    : undefined;
}

function isAbsent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function regularArtifact(filename: string): fs.Stats {
  const info = fs.lstatSync(filename);
  if (!info.isFile() || fs.realpathSync(filename) !== filename) {
    throw new Error("retained artifact must be a regular file in its workspace");
  }
  return info;
}

function withArtifact<T>(filename: string, read: (fd: number, info: fs.Stats) => T): T {
  regularArtifact(filename);
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() ||
        (process.platform === "linux" && fs.realpathSync(`/proc/self/fd/${fd}`) !== filename)) {
      throw new Error("retained artifact moved outside its workspace");
    }
    return read(fd, info);
  } finally {
    fs.closeSync(fd);
  }
}

function optionalDirectory(root: string): fs.Dirent[] {
  try {
    const info = fs.lstatSync(root);
    if (!info.isDirectory() || fs.realpathSync(root) !== root) {
      throw new Error("retained artifact workspace is not a real directory");
    }
    return fs.readdirSync(root, { withFileTypes: true });
  } catch (error) {
    if (isAbsent(error)) return [];
    throw error;
  }
}

function listDelivered(root: string, components: string[]): Artifact[] {
  const files: Artifact[] = [];
  for (const entry of optionalDirectory(path.join(root, ...components))) {
    const relative = [...components, entry.name];
    if (entry.isDirectory()) {
      files.push(...listDelivered(root, relative));
    } else if (entry.isFile()) {
      files.push({ category: "outputs", file: relative.join("/") });
    }
  }
  return files;
}

export function retainedArtifacts(dataDir: string, registry: string, registryData?: Buffer) {
  const canonical = fs.realpathSync(dataDir);
  let contents = registryData;
  if (!contents) {
    try {
      contents = withArtifact(registry, (fd, info) => {
        if (info.size > 1024 * 1024) throw new Error("retained artifact registry is too large");
        return fs.readFileSync(fd);
      });
    } catch (error) {
      if (!isAbsent(error)) throw error;
    }
  }
  const declared: unknown = contents ? JSON.parse(contents.toString("utf8")) : [];
  if (!Array.isArray(declared)) throw new Error("invalid retained artifact registry");
  const artifacts: Artifact[] = [...declared];
  for (const session of optionalDirectory(path.join(canonical, "outbox"))) {
    if (!session.isDirectory()) continue;
    artifacts.push(...listDelivered(canonical, ["outbox", session.name, deliveryDirectory]));
  }
  const files = new Map<string, string>();
  for (const artifact of artifacts) {
    if (!artifact || !["inputs", "outputs"].includes(artifact.category)) {
      throw new Error("invalid retained artifact category");
    }
    const parts = artifactPath(artifact.category, artifact.file);
    const source = path.join(canonical, ...parts);
    regularArtifact(source);
    files.set(`${artifact.category}/${artifact.file}`, source);
  }
  return { registry: contents, files: [...files].sort(([first], [second]) => first.localeCompare(second, "en")) };
}

export function copyRetainedArtifact(source: string, target: string): void {
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  withArtifact(source, (fd, before) => {
    const input = process.platform === "linux" ? `/proc/self/fd/${fd}` : source;
    fs.copyFileSync(input, target, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(target, 0o600);
    const after = regularArtifact(source);
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
      throw new Error("retained artifact changed during export");
    }
  });
}
