import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { sessionData } from "../dist/apps/server/session-data.js";
import { buildSessionWorkspacePaths, ensureSessionWorkspaceDirs } from "../dist/apps/server/sessions/workspace.js";
import { SQLITE_SCHEMA } from "../dist/apps/server/storage/schema.js";

test("session exports associate old and new deliveries, preserve conversations and omit account secrets and unretained files", () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "gateway-session-data-"));
  try {
    const root = path.join(temp, "live");
    fs.mkdirSync(root);
    const db = new DatabaseSync(path.join(root, "weixin-household-gateway.sqlite"));
    try {
      db.exec(SQLITE_SCHEMA);
      db.exec("INSERT INTO wechat_accounts(id,role,auth_token,uin,created_at,updated_at) VALUES('acc','family','PRIVATE-AUTH','private-uin','date','date')");
      const session = db.prepare("INSERT INTO sessions(id,wechat_account_id,contact_id,role,context_token,summary_text,memory_json,last_active_at,created_at,updated_at) VALUES(?,'acc',?,'family','PRIVATE-CONTEXT','summary','{}','date','date','date')");
      session.run('s1','contact-one'); session.run('s2','contact-two');
      const post = db.prepare("INSERT INTO messages (id,session_id,direction,message_type,text_content,file_path,created_at) VALUES(?,?,'inbound','text',?,?,'date')");
      post.run('m1','s1','retained discussion','/old-location/outbox/legacy.pdf');
      post.run('m2','s2','OTHER-PRIVATE-CHAT',null);
      db.prepare("INSERT INTO attachments(id,session_id,local_path,mime_type,file_name,size_bytes,created_at) VALUES('a1','s1','/old-location/outbox/legacy.pdf','application/pdf','legacy.pdf',1,'date')").run();
    } finally { db.close(); }
    function put(filename, value) {
      const target = path.join(root, filename);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, value);
    }
    put("outbox/legacy.pdf", "legacy result");
    put("inbox/s1/unretained.pdf", "UNRETAINED-ORIGINAL");
    put("outbox/s2/deliverables/private.txt", "OTHER-PRIVATE-ARTIFACT");
    put("outbox/orphan", "unassigned artifact");
    put("retained-artifacts.json", JSON.stringify([{category:"outputs",file:"outbox/legacy.pdf"},{category:"outputs",file:"outbox/orphan"}]));
    assert.equal(sessionData(root,new Set(["outputs"]),"s1").files.length, 1);
    const workspace = { config: { server: { dataDir: root } }, sessionId: "s1" };
    ensureSessionWorkspaceDirs(workspace);
    const { deliverablesDir } = buildSessionWorkspacePaths(workspace);
    fs.writeFileSync(path.join(deliverablesDir, "new.custom"), "new deliverable", { mode: 0o600 });
    const out=path.join(temp,"selection");
    sessionData(root, new Set(["conversation","outputs"]), "s1", out);
    const index=JSON.parse(fs.readFileSync(path.join(out,"manifest.json")));
    assert.deepEqual(index.files.map((x) => x.name).sort(), ["outputs/outbox/legacy.pdf","outputs/outbox/s1/deliverables/new.custom"]);
    assert.ok(index.files.every((x) => x.session === "s1" && x.readable));
    const text=fs.readFileSync(path.join(out,"conversations.jsonl"),"utf8");
    const conversation=JSON.parse(text);
    assert.equal(conversation.messages[0].text_content, "retained discussion");
    assert.equal(conversation.summary_text,"summary");
    assert.equal(conversation.attachments[0].id,"a1");
    assert.deepEqual(conversation.messages[0].attachment_ids, ["a1"]);
    assert.equal(conversation.attachments[0].retained_file,"outputs/outbox/legacy.pdf");
    assert.doesNotMatch(text+JSON.stringify(index),/PRIVATE-|unretained.pdf|old-location/);
    assert.equal(fs.existsSync(path.join(out,"inputs")),false);
    assert.equal(fs.readFileSync(path.join(out,index.files[1].name),"utf8"),"new deliverable");
    const all=sessionData(root,new Set(["outputs"]));
    assert.equal(all.files.find((x) => x.name === "outputs/outbox/orphan").session,null);
    assert.throws(() => sessionData(root,new Set(["outputs"]),"unknown"), /unknown session/);
    assert.throws(() => sessionData(root,new Set(["outputs"]),"s1",out),/exist/i);
    assert.throws(() => sessionData(root,new Set(["outputs"]),"s1",path.join(root,"outbox","nested")),/outside DATA_DIR/);
  } finally { fs.rmSync(temp,{recursive:true,force:true}); }
});
