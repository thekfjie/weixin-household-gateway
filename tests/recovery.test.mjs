import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { exportRecovery, recoverySources, restoreRecovery, verifyRecovery } from "../dist/apps/server/storage/recovery.js";
import { SQLITE_SCHEMA } from "../dist/apps/server/storage/schema.js";

test("recovery retains messages and attachment records without copying their files", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "household-recovery-"));
  const live = path.join(root, "live");
  const env = path.join(root, "gateway.env");
  const input = recoverySources(live, env);
  const bundle = path.join(root, "recovery");
  fs.mkdirSync(live);
  const db = new DatabaseSync(input.database);
  try {
    fs.writeFileSync(env, "DATA_DIR=/fixture\n", { mode: 0o600 });
    fs.writeFileSync(input.installState, "# fixture");
    fs.mkdirSync(path.join(live, "inbox"));
    fs.writeFileSync(path.join(live, "inbox", "old-message.pdf"), "excluded original");
    fs.writeFileSync(path.join(live, "inbox", "task-input.csv"), "original task input");
    fs.mkdirSync(path.join(live, "outbox", "session1", "deliverables"), { recursive: true });
    fs.writeFileSync(path.join(live, "outbox", "session1", "deliverables", "result.pdf"), "deliverable");
    fs.writeFileSync(path.join(live, "outbox", "session1", "reference.pdf"), "external download");
    fs.writeFileSync(input.artifactRegistry, JSON.stringify([{ category: "inputs", file: "inbox/task-input.csv" }]));
    db.exec(SQLITE_SCHEMA);
    db.exec("PRAGMA journal_mode=WAL");
    db.exec("INSERT INTO messages VALUES ('m1', 'session1', 'inbound', 'text', 'retained message', NULL, '2026-01-01', NULL)");
    db.exec("INSERT INTO attachments VALUES ('file1', 'session1', 'inbox/old-message.pdf', 'application/pdf', 'old-message.pdf', 32, 'pending', '2026-01-01')");
    await assert.rejects(exportRecovery(input, bundle), /pending outbound/);
    assert.ok(!fs.existsSync(bundle));
    db.exec("UPDATE attachments SET outbound_status='sent'");
    const exported = await exportRecovery(input, bundle);
    assert.equal(exported.data.messages, 1);
    assert.equal(exported.data.pendingFiles, 0);
    assert.deepEqual(Object.keys(exported.files).sort(),
      ["config/gateway.env", "data/install-state.env", "data/retained-artifacts.json", "data/schema.sql",
        "data/weixin-household-gateway.sqlite", "inputs/inbox/task-input.csv", "outputs/outbox/session1/deliverables/result.pdf"]);
    assert.ok(!fs.existsSync(path.join(bundle, "inputs", "inbox", "old-message.pdf")));
    assert.ok(!fs.existsSync(path.join(bundle, "outputs", "outbox", "session1", "reference.pdf")));
    assert.equal((await verifyRecovery(bundle)).data.messages, 1);
    const restored = path.join(root, "restored");
    await restoreRecovery(bundle, restored);
    assert.equal(fs.readFileSync(path.join(restored, "inbox", "task-input.csv"), "utf8"), "original task input");
    assert.equal(fs.readFileSync(path.join(restored, "outbox", "session1", "deliverables", "result.pdf"), "utf8"), "deliverable");
    await assert.rejects(restoreRecovery(bundle, restored), /empty DATA_DIR/);
    const target = new DatabaseSync(recoverySources(restored).database, { readOnly: true });
    try {
      assert.equal(target.prepare("SELECT text_content FROM messages").get().text_content, "retained message");
      assert.equal(target.prepare("SELECT outbound_status FROM attachments").get().outbound_status, "sent");
    } finally { target.close(); }
    fs.appendFileSync(path.join(bundle, "data", "schema.sql"), "-- altered\n");
    await assert.rejects(verifyRecovery(bundle), /checksum/);
    fs.writeFileSync(input.artifactRegistry, JSON.stringify([{ category: "outputs", file: "outbox/../gateway.env" }]));
    const bad = path.join(root, "invalid");
    await assert.rejects(exportRecovery(input, bad), /invalid retained artifact path/);
    assert.ok(!fs.existsSync(bad));
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
