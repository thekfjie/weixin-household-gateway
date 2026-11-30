import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { loadConfig } from "./config/index.js";
import { artifactRegistryName, copyRetainedArtifact, retainedArtifacts } from "./storage/artifacts.js";
import { gatewayDataPaths } from "./storage/paths.js";

const categories = ["conversation", "inputs", "outputs"] as const;
type Category = (typeof categories)[number];
type FileEntry = { name: string; session: string | null; bytes: number; readable: boolean };
type Session = { id: string; wechat_account_id: string; contact_id: string; role: string;
  status: string; created_at: string; last_active_at: string; message_count: number; attachment_count: number };

export function sessionData(dataDir: string, types: ReadonlySet<Category>, session?: string, destination?: string) {
  const root = fs.realpathSync(dataDir);
  const db = new DatabaseSync(gatewayDataPaths(root).database, { readOnly: true });
  let created: string | undefined;
  try {
    db.exec("PRAGMA busy_timeout=5000; BEGIN");
    const sessions = db.prepare(
      "SELECT s.id, s.wechat_account_id, s.contact_id, s.role, s.status, s.created_at, s.last_active_at," +
      " (SELECT COUNT(*) FROM messages WHERE session_id=s.id) AS message_count," +
      " (SELECT COUNT(*) FROM attachments WHERE session_id=s.id) AS attachment_count" +
      " FROM sessions s WHERE (? IS NULL OR s.id=?) ORDER BY s.last_active_at DESC, s.id"
    ).all(session ?? null, session ?? null) as Session[];
    if (session && !sessions.length) throw new Error("unknown session ID");

    const files: FileEntry[] = [];
    const sources = new Map<string, string>();
    if (types.has("inputs") || types.has("outputs")) {
      const known = new Set(db.prepare("SELECT id FROM sessions").all().map((row) => row.id));
      // Older deliveries at the workspace root can still have an owning message or attachment.
      const owners = db.prepare("SELECT session_id FROM attachments WHERE local_path = ? OR substr(local_path, -length(?)) = ?" +
        " UNION SELECT session_id FROM messages WHERE file_path = ? OR substr(file_path, -length(?)) = ?");
      for (const [name, source] of retainedArtifacts(root, path.join(root, artifactRegistryName)).files) {
        const [kind, , folder, ...rest] = name.split("/");
        if (!types.has(kind as Category)) continue;
        let owner = rest.length && folder && known.has(folder) ? folder : null;
        if (!owner) {
          const relative = name.slice(name.indexOf("/") + 1);
          const suffix = "/" + relative;
          const ids = owners.all(relative, suffix, suffix, relative, suffix, suffix).map((row) => row.session_id);
          if (ids.length === 1 && typeof ids[0] === "string" && known.has(ids[0])) owner = ids[0];
        }
        if (session && owner !== session) continue;
        let readable = true;
        try {
          fs.accessSync(source, fs.constants.R_OK);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EACCES") throw error;
          readable = false;
        }
        files.push({ name, session: owner, bytes: fs.lstatSync(source).size, readable });
        sources.set(name, source);
      }
    }

    const archiveFiles = new Map(files.map((file) => [file.name.slice(file.name.indexOf("/") + 1), file]));
    function retainedName(stored: unknown, sessionId: string): string | null {
      if (typeof stored !== "string") return null;
      const key = stored.replaceAll("\\", "/");
      for (const area of ["inbox", "outbox", "office"]) {
        const marker = "/" + area + "/";
        const start = key.lastIndexOf(marker);
        const file = archiveFiles.get(start < 0 ? key : key.slice(start + 1));
        if (file?.session === sessionId) return file.name;
      }
      return null;
    }
    const catalog = { format: "weixin-household-session-data", version: 1,
      types: [...types], sessions, files };
    if (destination) {
      const unavailable = files.filter((file) => !file.readable);
      if (unavailable.length) {
        throw new Error(`当前账号无法读取所选的 ${unavailable.length} 份文件。请用 list 查看 readable=false 的条目，并以有权读取它们的账号导出。`);
      }
      const output = path.resolve(destination);
      const parent = path.dirname(output);
      if (fs.realpathSync(parent) !== parent || output === root || output.startsWith(root + path.sep)) {
        throw new Error("choose a new directory outside DATA_DIR under a real parent");
      }
      fs.mkdirSync(output, { mode: 0o700 });
      created = output;
      if (types.has("conversation")) {
        const memory = db.prepare("SELECT summary_text, memory_json, updated_at FROM sessions WHERE id=?");
        const messages = db.prepare("SELECT id, session_id, direction, message_type, text_content, file_path, source_message_id, created_at" +
          " FROM messages WHERE session_id=? ORDER BY created_at, rowid");
        const attachments = db.prepare("SELECT id, session_id, local_path, file_name, mime_type, size_bytes, outbound_status, created_at" +
          " FROM attachments WHERE session_id=? ORDER BY created_at, rowid");
        const fd = fs.openSync(path.join(output, "conversations.jsonl"), "wx", 0o600);
        try {
          for (const row of sessions) {
            const idsByPath = new Map<string, string[]>();
            const metadata = attachments.all(row.id).map(({ local_path, ...fields }) => {
              if (typeof local_path === "string") {
                const ids = idsByPath.get(local_path) ?? [];
                ids.push(String(fields.id));
                idsByPath.set(local_path, ids);
              }
              return { ...fields, retained_file: retainedName(local_path, row.id) };
            });
            const history = messages.all(row.id).map(({ file_path, ...fields }) => ({
              ...fields, attachment_ids: typeof file_path === "string" ? idsByPath.get(file_path) ?? [] : [],
              retained_file: retainedName(file_path, row.id),
            }));
            const record = { ...row, ...memory.get(row.id), messages: history, attachments: metadata };
            fs.writeFileSync(fd, JSON.stringify(record) + "\n");
          }
        } finally { fs.closeSync(fd); }
      }
      for (const file of files) {
        const target = path.join(output, file.name);
        copyRetainedArtifact(sources.get(file.name)!, target);
        file.bytes = fs.lstatSync(target).size;
      }
      fs.writeFileSync(path.join(output, "manifest.json"), JSON.stringify(catalog, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    }
    return catalog;
  } catch (err) {
    if (created) fs.rmSync(created, { recursive: true, force: true });
    throw err;
  } finally { db.close(); }
}

if (require.main === module) {
  try {
    const { positionals, values } = parseArgs({ allowPositionals: true, options: {
      session: { type: "string" }, type: { type: "string", multiple: true }, out: { type: "string" },
    } });
    const [action] = positionals;
    if (positionals.length !== 1 || !["list", "export"].includes(action!) || (action === "export") !== !!values.out) {
      throw new Error("usage: pnpm session:data list|export [--session ID] [--type conversation|inputs|outputs] [--out NEW_DIRECTORY]");
    }
    const selected = new Set<Category>();
    for (const type of values.type ?? categories) {
      if (!categories.includes(type as Category)) throw new Error("unknown data type: " + type);
      selected.add(type as Category);
    }
    const catalog = sessionData(loadConfig().server.dataDir, selected, values.session, values.out);
    console.log(JSON.stringify(action === "list" ? catalog : { sessions: catalog.sessions.length,
      files: catalog.files.length, manifest: path.join(path.resolve(values.out!), "manifest.json") }, null, 2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
