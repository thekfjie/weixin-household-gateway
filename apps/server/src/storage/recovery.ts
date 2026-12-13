import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { artifactRegistryName, artifactRestorePath, copyRetainedArtifact, retainedArtifacts } from "./artifacts.js";
import { gatewayDataPaths } from "./paths.js";
import { SQLITE_SCHEMA } from "./schema.js";

const FORMAT = "weixin-household-recovery";
const DATABASE = "data/weixin-household-gateway.sqlite";
const SCHEMA = "data/schema.sql";
const INSTALL = "data/install-state.env";
const CONFIG = "config/gateway.env";
const ARTIFACT_REGISTRY = `data/${artifactRegistryName}`;
const MANIFEST = "manifest.json";

type Inventory = { accounts: number; sessions: number; messages: number; pendingFiles: number };
type Member = { bytes: number; sha256: string };
type Manifest = { format: string; version: number; data: Inventory; files: Record<string, Member> };

export function recoverySources(dataDir: string, environment = path.resolve(".env")) {
  const files = gatewayDataPaths(dataDir);
  return { dataDir, ...files, environment, artifactRegistry: path.join(dataDir, artifactRegistryName) };
}

export function checkDatabase(filename: string, full = false): Inventory {
  const info = fs.lstatSync(filename);
  if (!info.isFile()) throw new Error("gateway SQLite source is not a regular file");
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=5000");
    if (full) {
      const result = db.prepare("PRAGMA integrity_check").get();
      if (result?.integrity_check !== "ok" || db.prepare("PRAGMA foreign_key_check").get()) {
        throw new Error("gateway SQLite integrity check failed");
      }
    }
    return {
      accounts: Number(db.prepare("SELECT count(*) AS n FROM wechat_accounts").get()?.n),
      sessions: Number(db.prepare("SELECT count(*) AS n FROM sessions").get()?.n),
      messages: Number(db.prepare("SELECT count(*) AS n FROM messages").get()?.n),
      pendingFiles: Number(db.prepare("SELECT count(*) AS n FROM attachments WHERE outbound_status IN ('pending', 'uploading')").get()?.n),
    };
  } finally { db.close(); }
}

async function record(filename: string): Promise<Member> {
  const stat = fs.lstatSync(filename);
  if (!stat.isFile() || (process.platform !== "win32" && stat.mode & 0o077)) {
    throw new Error("recovery members must be private regular files");
  }
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(filename)) hash.update(chunk);
  return { bytes: stat.size, sha256: hash.digest("hex") };
}

function readConfig(filename: string): Buffer {
  if (!fs.lstatSync(filename).isFile()) throw new Error("recovery source is not a regular file");
  return fs.readFileSync(filename);
}

export async function exportRecovery(sources: ReturnType<typeof recoverySources>, output: string): Promise<Manifest> {
  const parent = path.dirname(output);
  const canonicalParent = fs.realpathSync(parent);
  if (canonicalParent !== parent || !fs.statSync(parent).isDirectory() ||
      (process.platform !== "win32" && fs.statSync(parent).mode & 0o022)) {
    throw new Error("recovery destination requires a private writable parent");
  }
  const dataDir = fs.realpathSync(sources.dataDir);
  const relative = path.relative(dataDir, output);
  if (["inbox", "outbox", "office"].includes(relative.split(path.sep)[0] ?? "")) {
    throw new Error("recovery destination is inside a session workspace");
  }
  fs.mkdirSync(output, { mode: 0o700 });
  try {
    const dbFile = path.join(output, DATABASE);
    fs.mkdirSync(path.dirname(dbFile), { mode: 0o700 });
    fs.mkdirSync(path.join(output, "config"), { mode: 0o700 });
    const environment = fs.existsSync(sources.environment) ? readConfig(sources.environment) : undefined;
    const db = new DatabaseSync(sources.database, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout=5000");
      db.prepare("VACUUM INTO ?").run(dbFile);
    } finally { db.close(); }
    fs.chmodSync(dbFile, 0o600);
    const data = checkDatabase(dbFile, true);
    if (data.pendingFiles > 0) throw new Error("gateway has pending outbound attachments; retry after they finish");
    const files: Record<string, Member> = { [DATABASE]: await record(dbFile) };
    const schema = fs.existsSync(sources.schema) ? readConfig(sources.schema) : SQLITE_SCHEMA;
    const members = [[SCHEMA, schema], [INSTALL, fs.existsSync(sources.installState) ? readConfig(sources.installState) : undefined],
      [CONFIG, environment]] as const;
    for (const [name, content] of members) {
      if (content === undefined) continue;
      const file = path.join(output, name);
      fs.writeFileSync(file, content, { flag: "wx", mode: 0o600 });
      files[name] = await record(file);
    }
    const retained = retainedArtifacts(sources.dataDir, sources.artifactRegistry);
    if (retained.registry) {
      const file = path.join(output, ARTIFACT_REGISTRY);
      fs.writeFileSync(file, retained.registry, { flag: "wx", mode: 0o600 });
      files[ARTIFACT_REGISTRY] = await record(file);
    }
    for (const [name, source] of retained.files) {
      const file = path.join(output, name);
      copyRetainedArtifact(source, file);
      files[name] = await record(file);
    }
    const current = retainedArtifacts(sources.dataDir, sources.artifactRegistry);
    if (JSON.stringify(retained.files) !== JSON.stringify(current.files) ||
        (retained.registry?.toString("utf8") !== current.registry?.toString("utf8"))) {
      throw new Error("retained artifacts changed during export");
    }
    if (environment && !readConfig(sources.environment).equals(environment)) {
      throw new Error("gateway configuration changed during export");
    }
    const manifest = { format: FORMAT, version: 2, data, files };
    fs.writeFileSync(path.join(output, MANIFEST), JSON.stringify(manifest, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    return manifest;
  } catch (error) {
    fs.rmSync(output, { recursive: true, force: true });
    throw error;
  }
}

export async function verifyRecovery(directory: string): Promise<Manifest> {
  const root = fs.lstatSync(directory);
  if (!root.isDirectory() || fs.realpathSync(directory) !== directory ||
      (process.platform !== "win32" && root.mode & 0o077)) throw new Error("use a private recovery directory");
  const filename = path.join(directory, MANIFEST);
  await record(filename);
  const manifest = JSON.parse(fs.readFileSync(filename, "utf8")) as Manifest;
  if (manifest.format !== FORMAT || ![1, 2].includes(manifest.version) || !manifest.files?.[DATABASE] || !manifest.files[SCHEMA]) {
    throw new Error("invalid gateway recovery manifest");
  }
  for (const [name, expected] of Object.entries(manifest.files)) {
    const legacy = [DATABASE, SCHEMA, INSTALL, CONFIG].includes(name);
    if (!legacy && (manifest.version === 1 || (name !== ARTIFACT_REGISTRY && !artifactRestorePath(name)))) {
      throw new Error("invalid gateway recovery member");
    }
    const file = path.join(directory, name);
    if (fs.realpathSync(file) !== file) throw new Error("gateway recovery member is a symbolic link");
    const result = await record(file);
    if (result.bytes !== expected.bytes || result.sha256 !== expected.sha256) {
      throw new Error("gateway recovery member failed checksum verification");
    }
  }
  const data = checkDatabase(path.join(directory, DATABASE), true);
  if (data.accounts !== manifest.data.accounts || data.sessions !== manifest.data.sessions ||
      data.messages !== manifest.data.messages || data.pendingFiles !== 0) throw new Error("invalid gateway recovery counts");
  return manifest;
}

export async function restoreRecovery(directory: string, dataDir: string): Promise<void> {
  const manifest = await verifyRecovery(directory);
  if (fs.existsSync(dataDir) && fs.readdirSync(dataDir).length > 0) {
    throw new Error("configure an empty DATA_DIR before restoring the recovery bundle");
  }
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  for (const name of Object.keys(manifest.files)) {
    const artifact = artifactRestorePath(name);
    if (artifact) {
      copyRetainedArtifact(path.join(directory, name), path.join(dataDir, ...artifact));
    } else if (name.startsWith("data/")) {
      const target = path.join(dataDir, path.basename(name));
      fs.copyFileSync(path.join(directory, name), target, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(target, 0o600);
    } else if (name === CONFIG) {
      const target = path.join(dataDir, "gateway.env");
      fs.copyFileSync(path.join(directory, name), target, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(target, 0o600);
    }
  }
}
