import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { closeDb, initDb } from '../server/db.js';
import test from 'node:test';
import { config } from '../server/config.js';
import { createLiteChatServer } from '../server/index.js';
import { createConversation, handleWebChatSend, handleWebToolConfirm } from '../server/services/chat.js';
import { archiveDraftsToConversation, migrateAttachments, saveDraftUpload } from '../server/services/files.js';
import { atPath, byId, copyNode, disk, findSpaceDirs, formatWorkspacePrefix, history, historyDir, migrateWorkspaceLayout, mutate, nodes, one, run, snapshot, spaceDirName, uniquePath } from '../server/services/workspace.js';
import { markInternalWrite, syncDiskPath } from '../server/services/workspaceWatcher.js';
import { mcpManager } from '../server/services/mcp.js';
import { editText, executeWorkspaceTool, workspaceTools } from '../server/services/workspaceTools.js';
import { projectPath } from '../web/src/lib/preview.js';

test('HTML 预览保留外部链接并区分项目相对路径和根路径', () => {
  for (const url of ['https://cdn.example/lib.js', 'http://example.org/image.png', '//example.org/style.css', 'data:image/png;base64,AA==', 'blob:local', '#logo']) {
    assert.equal(projectPath('pages/index.html', url), null);
  }
  assert.equal(projectPath('pages/index.html', '../styles/base.css?v=2'), 'styles/base.css');
  assert.equal(projectPath('styles/base.css', './theme.css'), 'styles/theme.css');
  assert.equal(projectPath('pages/index.html', '/assets/a%20b.png#icon'), 'assets/a b.png');
  assert.throws(() => projectPath('index.html', '../other/file.js'), /越界/);
});

test('旧库首次升级备份数据库和分区文件，重复启动不重复导入', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'litechat-upgrade-'));
  const original = config.workspacesDir;
  config.workspacesDir = path.join(temp, 'workspaces');
  try {
    const filename = path.join(temp, 'old.sqlite');
    const database = initDb(filename);
    database.exec(`ALTER TABLE workspace_files DROP COLUMN node_id;
      ALTER TABLE workspace_files DROP COLUMN file_version;
      INSERT INTO conversations(id,source,title,agent_name_snapshot,provider_id,model_id,created_at,updated_at) VALUES('cv_old','web','old','agent','p','m',1,1);
      INSERT INTO workspace_files(id,conversation_id,origin,original_name,storage_key,mime_type,ext,size_bytes,created_at)
        VALUES('fil_old','cv_old','upload','demo.txt','uploads/fil_old.txt','text/plain','.txt',3,1)`);
    closeDb();
    fs.mkdirSync(path.join(config.workspacesDir,'cv_old','uploads'),{recursive:true});
    fs.writeFileSync(path.join(config.workspacesDir,'cv_old','uploads','fil_old.txt'),'old');
    for (let index = 0; index < 2; index++) {
      initDb(filename);
      migrateAttachments();
      assert.equal(history(byId('fil_old')).length,1);
      closeDb();
    }
    const backups = fs.readdirSync(temp).filter(name => name.startsWith('before-workspace-'));
    assert.equal(backups.length,1);
    const backup = path.join(temp, backups[0]);
    assert.equal(fs.readFileSync(path.join(backup,'workspaces','cv_old','uploads','fil_old.txt'),'utf8'),'old');
    const prior = new DatabaseSync(path.join(backup,'database.sqlite'),{ readOnly:true });
    assert.equal(prior.prepare('SELECT id FROM workspace_files').get().id,'fil_old');
    prior.close();
  } finally {
    closeDb();
    config.workspacesDir = original;
    fs.rmSync(temp,{recursive:true,force:true});
  }
});

test('精确编辑保留空行和 CRLF，拒绝歧义、越界及重叠', () => {
  const text = 'first\r\n\r\n  cat\r\n  cat\r\n';
  const change = { oldText: '  cat', newText: '  dog' };
  const scoped = { ...change, startLine: 4, endLine: 4 };
  assert.throws(() => editText(text, [change]), /唯一/);
  assert.throws(() => editText(text, [scoped, scoped]), /重叠/);
  assert.throws(() => editText(text, [{ ...scoped, endLine: 7 }]), /行范围/);
  assert.equal(editText(text, [scoped, { oldText: 'first\n', newText: 'second\n' }]), 'second\r\n\r\n  cat\r\n  dog\r\n');
});

test('共享项目：模板、工具授权与确认、版本竞争、旧附件迁移和删除边界', { timeout: 15000 }, async context => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'litechat-project-'));
  const original = { workspacesDir: config.workspacesDir, draftsDir: config.draftsDir, masterKeyPath: config.masterKeyPath };
  config.workspacesDir = path.join(temp, 'files');
  config.draftsDir = path.join(temp, 'drafts');
  config.masterKeyPath = path.join(temp, 'master');
  const server = createLiteChatServer({ dbPath: ':memory:' });
  const calls = [];
  let readPath = 'src/app.js';
  let searching = false;
  const upstream = http.createServer(async (req, res) => {
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const body = JSON.parse(Buffer.concat(parts));
    calls.push(body);
    const outputs = body.input.filter(item => item.type === 'function_call_output');
    const name = searching ? 'workspace_search' : outputs.length ? 'workspace_edit' : 'workspace_read';
    const args = searching ? { query:'WORLD' } : { path: readPath };
    if (outputs.length && !searching) {
      args.edits = [{ oldText: 'hello', newText: 'world' }];
    }
    const item = outputs.length >= (searching || readPath.endsWith('.png') ? 1 : 2) ? { type:'message', role:'assistant', content:[{ type:'output_text', text:'done' }] }
      : { type:'function_call', name, call_id:`call_${calls.length}`, arguments:JSON.stringify(args) };
    res.writeHead(200, { 'Content-Type':'application/json' });
    res.end(JSON.stringify({ id:`resp_${calls.length}`, status:'completed', output:[item] }));
  });
  context.after(async () => {
    await server.shutdown();
    upstream.closeAllConnections();
    upstream.close();
    Object.assign(config, original);
    fs.rmSync(temp, { recursive:true, force:true });
  });
  await Promise.all([server.httpServer, upstream].map(listener => new Promise(resolve => listener.listen(0, '127.0.0.1', resolve))));
  const base = `http://127.0.0.1:${server.httpServer.address().port}`;
  async function request(route, method = 'GET', body, status = 200) {
    const response = await fetch(`${base}/api/${route}`, { method, headers: { 'X-LiteChat-Request':'1', 'Content-Type':'application/json', Origin:base }, body:JSON.stringify(body) });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  }
  run(`INSERT INTO providers(id,name,base_url,created_at,updated_at) VALUES('p','test',?,1,1)`, `http://127.0.0.1:${upstream.address().port}`);
  run(`INSERT INTO models(id,provider_id,model_id,display_name,supports_tools,created_at) VALUES('m','p','demo','demo',1,1)`);
  run(`INSERT INTO agents(id,name,prompt,provider_id,model_id,web_policy,workspace_permission,created_at,updated_at) VALUES('a','助手','test','p','demo','manual','write',1,1)`);
  const agent = one('SELECT * FROM agents');
  const entries = [{ path:'src', kind:'dir' }, { path:'src/app.js', kind:'file', content:'hello\r\n\r\n' }];
  const template = await request('settings/agents/a/template','PUT',{ version:null, entries });
  const project = await request('projects','POST',{ name:'demo',agent:'a',version:template.version });
  const space = project.id;
  const chat = () => createConversation({ source:'web', agent, providerId:'p',modelId:'demo',title:'任务',projectId:space });
  const first = chat();
  const second = chat();
  assert.equal((await request(`chats?project_id=${space}`)).chats.length,2);
  assert.equal((await request('chats')).chats.length,0);
  const file = atPath(space,'src/app.js');
  const read = executeWorkspaceTool(second,'workspace_read',{ path:file.path }).text;
  assert.equal(read,'File: src/app.js\nLines: 1-3 of 3\n\n1|hello\n2|\n3|');
  const hit = (await request(`workspaces/${space}/search?q=hello`)).items[0];
  assert.equal(hit.nodeId,file.id);
  assert.equal(hit.version,file.version);
  const nameHit = (await request(`workspaces/${space}/search?q=app.js`)).items[0];
  assert.equal(nameHit.match, 'name');
  assert.equal(nameHit.nodeId, file.id);
  assert.equal(executeWorkspaceTool(second,'workspace_read',{ path:'../file' }).isError,true);
  assert.equal(workspaceTools(first.id).length,9);
  await handleWebChatSend({ conversationId:first.id,text:'edit',emit:()=>{} });
  assert.equal(calls[0].tools.length,9);
  // manual 模式下先确认 workspace_read，再确认 workspace_edit
  const readPending1 = one(`SELECT * FROM tool_calls WHERE state='pending'`);
  assert.equal(readPending1?.tool_name,'workspace_read');
  await handleWebToolConfirm({ conversationId:first.id, toolCallId:readPending1.id, approve:true, emit:()=>{} });
  const pending = one(`SELECT * FROM tool_calls WHERE state='pending'`);
  assert.equal(pending?.tool_name,'workspace_edit');
  assert.equal((await request(`workspaces/${space}/preview/${pending.id}`)).modified,'world\r\n\r\n');
  const save = { content:'本地修改', expectedVersion:file.version };
  const next = await request(`files/${file.id}/content`,'PUT',save);
  await request(`files/${file.id}/content`,'PUT',save,409);
  await handleWebToolConfirm({ conversationId:first.id, toolCallId:pending.id, approve:true, emit:()=>{} });
  assert.equal(JSON.parse(one('SELECT result_text FROM tool_calls WHERE id=?',pending.id).result_text).code,'text_not_found');
  assert.equal(fs.readFileSync(snapshot(next).filePath,'utf8'),save.content);
  const restored = await request(`files/${file.id}/revert`,'POST',{ expectedVersion:next.version,sourceVersion:file.version });
  assert.notEqual(restored.version,file.version);
  assert.equal(history(file).length,3);
  await handleWebChatSend({ conversationId:second.id,text:'edit',emit:()=>{} });
  const readPending2 = one(`SELECT * FROM tool_calls WHERE state='pending'`);
  assert.equal(readPending2?.tool_name,'workspace_read');
  await handleWebToolConfirm({ conversationId:second.id, toolCallId:readPending2.id, approve:true, emit:()=>{} });
  const approved = one(`SELECT * FROM tool_calls WHERE state='pending'`);
  await handleWebToolConfirm({ conversationId:second.id, toolCallId:approved.id, approve:true, emit:()=>{} });
  assert.equal(fs.readFileSync(snapshot(byId(file.id)).filePath,'utf8'),'world\r\n\r\n');
  await assert.rejects(handleWebToolConfirm({ conversationId:second.id, toolCallId:approved.id, approve:true }),/已处理/);
  // 验证：助手配置为自动执行（web_policy='auto'）且具备读写权限时，workspace_edit 自动执行，不需手动确认
  run(`UPDATE agents SET web_policy='auto' WHERE id='a'`);
  mutate(space, { action:'save', id:file.id, expectedVersion:byId(file.id).version, content:'hello\r\n\r\n' });
  const third = chat();
  await handleWebChatSend({ conversationId:third.id, text:'auto-edit', emit:()=>{} });
  assert.equal(one(`SELECT * FROM tool_calls WHERE state='pending'`), undefined);
  assert.equal(fs.readFileSync(snapshot(byId(file.id)).filePath,'utf8'),'world\r\n\r\n');
  readPath = 'logo.png';
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
  mutate(space, { action:'create', path:readPath, bytes:Buffer.from(png,'base64') });
  const omitted = executeWorkspaceTool(third,'workspace_read',{ path:readPath });
  assert.match(omitted.text,/Image omitted/);
  assert.equal(omitted.imageUrl,undefined);
  const lastOutput = () => calls.at(-1).input.find(item => item.type === 'function_call_output').output;
  for (const policy of ['auto', 'manual']) {
    run(`UPDATE models SET supports_vision=1 WHERE id='m'`);
    run(`UPDATE agents SET web_policy=? WHERE id='a'`,policy);
    const imageChat = chat();
    await handleWebChatSend({ conversationId:imageChat.id,text:'image',emit:()=>{} });
    if (policy === 'manual') {
      const call = one(`SELECT id FROM tool_calls WHERE conversation_id=? AND state='pending'`,imageChat.id);
      await handleWebToolConfirm({ conversationId:imageChat.id,toolCallId:call.id,approve:true,emit:()=>{} });
    }
    const result = one('SELECT result_text FROM tool_calls WHERE conversation_id=?',imageChat.id).result_text;
    assert.match(result,/Type: image\/png/);
    assert.doesNotMatch(result,/base64/);
    assert.deepEqual(lastOutput(),[{ type:'input_text',text:result },{ type:'input_image',image_url:`data:image/png;base64,${png}` }]);
    run(`UPDATE models SET supports_vision=0 WHERE id='m'`);
    await handleWebChatSend({ conversationId:imageChat.id,text:'continue',emit:()=>{} });
    assert.match(lastOutput(),/Image omitted/);
    assert.doesNotMatch(JSON.stringify(calls.at(-1).input),/base64/);
  }
  await request(`projects/${space}`,'PATCH',{ permission:'read' });
  assert.equal(workspaceTools(first.id).length,4);
  assert.equal(executeWorkspaceTool(first,'workspace_mkdir',{ path:'bad' }).isError,true);
  searching = true;
  for (const policy of ['auto', 'manual']) {
    run(`UPDATE agents SET web_policy=? WHERE id='a'`,policy);
    const searchChat = chat();
    await handleWebChatSend({ conversationId:searchChat.id,text:'search',emit:()=>{} });
    if (policy === 'manual') {
      const call = one(`SELECT id FROM tool_calls WHERE conversation_id=? AND state='pending'`,searchChat.id);
      await handleWebToolConfirm({ conversationId:searchChat.id, toolCallId:call.id, approve:true, emit:()=>{} });
    }
    assert.equal(lastOutput(), '1 match in 1 file\n\nsrc/app.js\n1|world');
  }
  const other = createConversation({ source:'web',agent,providerId:'p',modelId:'demo',title:'独立' });
  assert.equal(findSpaceDirs(other.id).length, 0);
  assert.throws(()=>archiveDraftsToConversation({ conversationId:other.id, draftIds:[], references:[file] }),/引用/);
  const draft = saveDraftUpload(Buffer.from('a'),'index.html').draft;
  const [attachment] = archiveDraftsToConversation({ conversationId:first.id, messageId:'m', draftIds:[draft.id] });
  const old = byId(attachment.id);
  run('DELETE FROM workspace_nodes WHERE id=?',old.id);
  run('UPDATE workspace_files SET node_id=NULL,file_version=NULL WHERE node_id=?',old.id);
  migrateAttachments(); migrateAttachments();
  assert.equal(history(atPath(space,'index.html')).length,1);
  // 校验项目目录使用创建时间前缀且只包含真实文件结构（无 blob_* 文件）
  const projDir = disk(space);
  assert.equal(path.basename(projDir), `${formatWorkspacePrefix(project.created_at)}${space}`);
  assert.equal(fs.existsSync(path.join(projDir, 'src', 'app.js')), true);
  assert.equal(fs.existsSync(path.join(projDir, 'index.html')), true);
  assert.equal(fs.readdirSync(projDir).some(name => name.startsWith('blob_')), false);
  // 校验层级排序：同级目录与深层子级排在同级文件 test.md 之前
  mutate(space, { action:'create', path:'test.md', content:'root' });
  mutate(space, { action:'mkdir', path:'test' });
  mutate(space, { action:'mkdir', path:'test/test2' });
  assert.throws(() => mutate(space, { action:'mkdir', path:'test/test2/a/b' }));
  mutate(space, { action:'mkdir', path:'test/test2/level3' });
  mutate(space, { action:'create', path:'test/test2/level3/deep.txt', content:'ok' });
  const orderedPaths = nodes(space).filter(n => !n.deleted).map(n => n.path);
  assert.ok(orderedPaths.indexOf('test') < orderedPaths.indexOf('test/test2'));
  assert.ok(orderedPaths.indexOf('test/test2') < orderedPaths.indexOf('test/test2/level3/deep.txt'));
  assert.ok(orderedPaths.indexOf('test/test2/level3/deep.txt') < orderedPaths.indexOf('test.md'));
  await request(`chats/${first.id}`,'DELETE');
  await request(`chats/${second.id}`,'DELETE');
  assert.equal(history(file).length,6);
  assert.ok(atPath(space,'index.html'));
  const standalone = mutate(other.id,{ action:'create',path:'keep.txt',content:'keep' });
  const otherDir = disk(other.id);
  assert.equal(path.basename(otherDir), `${formatWorkspacePrefix(other.created_at)}${other.id}`);
  assert.equal(fs.existsSync(path.join(otherDir, 'keep.txt')), true);
  assert.equal(fs.readFileSync(snapshot(standalone).filePath,'utf8'),'keep');
  await request(`projects/${space}`,'DELETE');
  assert.equal(byId(file.id),undefined);
  assert.equal(fs.existsSync(path.join(historyDir(), space)), false);
  assert.equal(fs.readFileSync(snapshot(standalone).filePath,'utf8'),'keep');
});

test('迁移旧版 blob_* 文件、无前缀目录与无文件空聊天目录', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'litechat-migrate-layout-'));
  const original = config.workspacesDir;
  config.workspacesDir = path.join(temp, 'workspaces');
  try {
    initDb(path.join(temp, 'migrate.sqlite'));
    const projectCreated = new Date(2026, 11, 26, 16, 59, 59).getTime();
    const chatCreated = new Date(2026, 11, 25, 9, 8, 7).getTime();
    run(`INSERT INTO projects(id,name,permission,created_at) VALUES('pr_legacy','demo','write',?)`, projectCreated);
    run(`INSERT INTO conversations(id,source,title,agent_name_snapshot,provider_id,model_id,workspace_ready,created_at,updated_at)
      VALUES('cv_empty','web','empty','a','p','m',1,?,?)`, chatCreated, chatCreated);
    run(`INSERT INTO workspace_nodes(id,space,path,kind,version,deleted) VALUES('n1','pr_legacy','test.md','file','r1',0)`);
    run(`INSERT INTO workspace_versions(id,node,path,storage_key,size,mime,action,actor,created)
      VALUES('r1','n1','test.md','blob_legacy123',5,'text/markdown','create','用户',?)`, projectCreated);
    run(`INSERT INTO workspace_nodes(id,space,path,kind,version,deleted) VALUES('n2','pr_legacy','test','dir','r2',0)`);
    run(`INSERT INTO workspace_versions(id,node,path,storage_key,size,mime,action,actor,created)
      VALUES('r2','n2','test',NULL,0,'','mkdir','用户',?)`, projectCreated);
    fs.mkdirSync(path.join(config.workspacesDir, 'pr_legacy'), { recursive: true });
    fs.writeFileSync(path.join(config.workspacesDir, 'pr_legacy', 'blob_legacy123'), 'hello');
    fs.mkdirSync(path.join(config.workspacesDir, 'cv_empty', 'uploads'), { recursive: true });

    migrateWorkspaceLayout();
    migrateWorkspaceLayout();

    const expectedDir = path.join(config.workspacesDir, '2026-12-26.165959-pr_legacy');
    assert.equal(spaceDirName('pr_legacy'), '2026-12-26.165959-pr_legacy');
    assert.equal(fs.existsSync(path.join(expectedDir, 'test.md')), true);
    assert.equal(fs.readFileSync(path.join(expectedDir, 'test.md'), 'utf8'), 'hello');
    assert.equal(fs.existsSync(path.join(expectedDir, 'test')), true);
    assert.equal(fs.existsSync(path.join(expectedDir, 'blob_legacy123')), false);
    assert.equal(fs.existsSync(path.join(config.workspacesDir, 'pr_legacy')), false);
    assert.equal(fs.existsSync(path.join(config.workspacesDir, 'cv_empty')), false);
  } finally {
    closeDb();
    config.workspacesDir = original;
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('工作台扩展能力：纯 UUID、任意文件类型、数字递增重命名、非空文件夹复制/删除/还原与直传', async context => {
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'litechat-wb-ext-'));
  const original = { workspacesDir: config.workspacesDir, draftsDir: config.draftsDir, masterKeyPath: config.masterKeyPath };
  config.workspacesDir = path.join(temp, 'files');
  config.draftsDir = path.join(temp, 'drafts');
  config.masterKeyPath = path.join(temp, 'master');
  const server = createLiteChatServer({ dbPath: ':memory:' });
  context.after(async () => {
    await server.shutdown();
    Object.assign(config, original);
    fs.rmSync(temp, { recursive: true, force: true });
  });
  await new Promise(resolve => server.httpServer.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.httpServer.address().port}`;
  const headers = { 'X-LiteChat-Request': '1', 'Content-Type': 'application/json', Origin: base };

  // 创建项目应返回无前缀纯 UUID
  const projRes = await fetch(`${base}/api/projects`, { method: 'POST', headers, body: JSON.stringify({ name: 'ext-demo' }) });
  assert.equal(projRes.status, 200);
  const proj = await projRes.json();
  assert.match(proj.id, UUID_RE);

  // 创建网页与 Siri 会话应返回无前缀纯 UUID
  run(`INSERT INTO providers(id,name,base_url,created_at,updated_at) VALUES('p','t','http://127.0.0.1:9',1,1)`);
  run(`INSERT INTO models(id,provider_id,model_id,display_name,supports_tools,created_at) VALUES('m','p','d','d',1,1)`);
  run(`INSERT INTO agents(id,name,prompt,provider_id,model_id,web_policy,workspace_permission,created_at,updated_at) VALUES('a','助手','t','p','d','auto','write',1,1)`);
  const agent = one('SELECT * FROM agents');
  const webChat = createConversation({ source: 'web', agent, providerId: 'p', modelId: 'd', title: '网页' });
  const siriChat = createConversation({ source: 'siri', agent, providerId: 'p', modelId: 'd', title: 'Siri' });
  assert.match(webChat.id, UUID_RE);
  assert.match(siriChat.id, UUID_RE);

  const invoke = (name, args) => executeWorkspaceTool(webChat, `workspace_${name}`, args).text;
  const tool = (name, args) => JSON.parse(invoke(name, args));
  const target = { path:'test.txt' };
  const edit = (oldText, newText) => tool('edit', { ...target, edits:[{ oldText, newText }] });
  const tools = workspaceTools(webChat.id);
  assert.deepEqual(tools.map(item => item.tool_name), ['workspace_info','workspace_list','workspace_search','workspace_read','workspace_mkdir','workspace_write','workspace_edit','workspace_move','workspace_delete']);
  assert.doesNotMatch(JSON.stringify(tools), /version|lineCount/i);
  assert.deepEqual(tool('write', { ...target, content:'' }), { ok:true, ...target, action:'create' });
  assert.equal(invoke('read',target),'File: test.txt\n[Empty file]');
  assert.equal(edit('', 'first\nsecond').ok,true);
  assert.equal(edit('', 'overwrite').ok,false);
  assert.equal(tool('write', { ...target, content:'overwrite' }).code,'already_exists');
  assert.equal(invoke('read',{ ...target, endLine:1 }),'File: test.txt\nLines: 1-1 of 2\n\n1|first\n\n[More content available. Next startLine: 2]');
  assert.equal(tool('read',{ ...target, startLine:2, endLine:1 }).code,'invalid_range');
  const current = atPath(webChat.id,target.path);
  mutate(webChat.id,{ action:'save', id:current.id, expectedVersion:current.version, content:'first\nuser' });
  assert.equal(edit('first','new').ok,true);
  assert.equal(edit('new','final').ok,true);
  assert.equal(edit('new','invalid').code,'text_not_found');
  assert.equal(invoke('read',target),'File: test.txt\nLines: 1-2 of 2\n\n1|final\n2|user');
  assert.doesNotMatch(invoke('list',{ path:'' }),/nodeId|version/i);
  const search = args => executeWorkspaceTool(webChat, 'workspace_search', args);
  assert.equal((await search({ query:'FINAL' })).text, '1 match in 1 file\n\ntest.txt\n1|final');
  fs.writeFileSync(disk(webChat.id,'local.txt'),'local');
  assert.equal(tool('write',{ path:'local.txt',content:'overwrite' }).code,'already_exists');
  assert.equal(tool('move',{ ...target,targetPath:'local.txt' }).code,'already_exists');
  assert.equal(tool('move',{ ...target,targetPath:'new.txt' }).path,'new.txt');
  assert.equal(tool('delete',{ path:'new.txt' }).ok,true);
  assert.equal(tool('read',{ path:'new.txt' }).code,'not_found');
  const large = { path:'large.txt' };
  tool('write',{ ...large,content:'row\n'.repeat(500) });
  assert.match(invoke('read',large),/Next startLine: 201/);
  assert.match(invoke('read',{ ...large,endLine:999 }),/Next startLine: 501/);
  assert.equal(invoke('read',{ ...large,startLine:501 }),'File: large.txt\nLines: 501-501 of 501\n\n501|');
  mutate(webChat.id,{ action:'create', path:'doc.pdf', bytes:Buffer.from('%PDF-1.4') });
  assert.equal(invoke('read',{ path:'doc.pdf' }),'File: doc.pdf\nType: application/pdf\nSize: 8 bytes\n[Binary file. Content reading is not supported.]');

  await context.test('正文搜索仅扫活跃文本，按文件分组，区分字面量与正则并支持 Glob', async () => {
    const schema = tools.find(item => item.tool_name === 'workspace_search').input_schema_json;
    assert.ok(mcpManager.validateArgs(schema, { query:'a.b' }).ok);
    for (const args of [{ query:'' }, { query:'a', path:'' }, { query:'a', cursor:0 }, { query:'a', maxResults:201 }]) {
      assert.equal(mcpManager.validateArgs(schema, args).ok, false);
    }
    tool('mkdir', { path:'src' });
    tool('write', { path:'src/demo.js', content:'one\r\nA.B a.b\r\n  axb' });
    tool('write', { path:'other.txt', content:'a.b' });
    assert.equal((await search({ query:'a.b' })).text, '2 matches in 2 files\n\nsrc/demo.js\n2|A.B a.b\n\nother.txt\n1|a.b');
    for (const includePattern of ['src/**', '**/*.js', 'src/demo.js']) {
      const result = await search({ query:'a.b|^one$', isRegexp:true, includePattern, maxResults:3 });
      assert.equal(result.text, '3 matches in 1 file\n\nsrc/demo.js\n1|one\n2|A.B a.b\n3|  axb');
    }
    assert.equal((await search({ query:'demo|final|local|PDF', isRegexp:true })).text, 'No matches found.');
    assert.equal((await search({ query:'[', isRegexp:true })).isError, true);
    assert.equal((await search({ query:'a', includePattern:'../**' })).isError, true);
    const limited = await search({ query:'row', maxResults:2 });
    assert.match(limited.text, /^2 matches in 1 file\n\nlarge.txt\n1\|row\n2\|row\n\n\[Results truncated/);
    assert.match((await search({ query:'row' })).text, /\n50\|row\n\n\[Results truncated/);
    tool('write', { path:'wide.txt', content: `${'长'.repeat(800)}命中\n`.repeat(40) });
    const wide = await search({ query:'命中' });
    assert.match(wide.text, /\n1\|…长+命中\n/);
    assert.match(wide.text, /Results truncated/);
    assert.ok(Buffer.byteLength(wide.text) <= 32768);
    assert.equal((await search({ query:'a.b', path:'src' })).isError, true);
  });

  // 支持创建任意扩展名、无扩展名、空文件及二进制文件
  mutate(proj.id, { action: 'create', path: 'script.py', content: 'print(1)\n' });
  mutate(proj.id, { action: 'create', path: 'Makefile', content: 'all:\n' });
  mutate(proj.id, { action: 'create', path: 'empty.xyz', content: '' });
  const binNode = mutate(proj.id, { action: 'create', path: 'data.bin', bytes: Buffer.from([0x00, 0x01, 0x02, 0xff]) });
  assert.equal(binNode.mime, 'application/octet-stream');

  // 直传任意类型文件并自动创建目录链 + 同名数字递增重命名
  const form1 = new FormData();
  form1.append('file', new Blob([new Uint8Array([0, 2, 4, 6])]), 'raw.custom');
  form1.append('path', 'dropDir/sub/raw.custom');
  const up1 = await (await fetch(`${base}/api/workspaces/${proj.id}/upload`, {
    method: 'POST', headers: { 'X-LiteChat-Request': '1', Origin: base }, body: form1,
  })).json();
  assert.equal(up1.path, 'dropDir/sub/raw.custom');

  const form2 = new FormData();
  form2.append('file', new Blob(['hello']), 'raw.custom');
  form2.append('path', 'dropDir/sub/raw.custom');
  const up2 = await (await fetch(`${base}/api/workspaces/${proj.id}/upload`, {
    method: 'POST', headers: { 'X-LiteChat-Request': '1', Origin: base }, body: form2,
  })).json();
  assert.equal(up2.path, 'dropDir/sub/raw (2).custom');
  assert.equal(uniquePath(proj.id, 'dropDir/sub/raw (2).custom'), 'dropDir/sub/raw (3).custom');

  // 复制非空文件夹到同级（自动重命名为 dropDir (2)）
  const dropDir = atPath(proj.id, 'dropDir');
  const copied = copyNode(proj.id, dropDir.id, '');
  assert.equal(copied.path, 'dropDir (2)');
  assert.ok(atPath(proj.id, 'dropDir (2)/sub/raw.custom'));
  assert.ok(atPath(proj.id, 'dropDir (2)/sub/raw (2).custom'));

  // 不允许将文件夹复制到自身子目录
  assert.throws(() => copyNode(proj.id, dropDir.id, 'dropDir/sub'), /自身/);

  // 递归删除非空文件夹并还原
  const trashRes = await fetch(`${base}/api/workspaces/${proj.id}/nodes/${copied.id}`, {
    method: 'DELETE', headers, body: JSON.stringify({ expectedVersion: copied.version, recursive: true }),
  });
  assert.equal(trashRes.status, 200);
  const trashed = await trashRes.json();
  assert.equal(trashed.deleted, 1);
  assert.equal(atPath(proj.id, 'dropDir (2)/sub/raw.custom'), undefined);

  const restoreRes = await fetch(`${base}/api/workspaces/${proj.id}/nodes/${copied.id}/restore`, {
    method: 'POST', headers, body: JSON.stringify({ expectedVersion: trashed.version }),
  });
  assert.equal(restoreRes.status, 200);
  assert.ok(atPath(proj.id, 'dropDir (2)/sub/raw.custom'));

  // 验证磁盘外部修改实时同步：外部创建 -> 修改 -> 相同内容去重 -> 内部写入抑制 -> 外部删除
  const extFilePath = path.join(disk(proj.id), 'ext.txt');
  fs.writeFileSync(extFilePath, 'v1', 'utf8');
  assert.equal(syncDiskPath(proj.id, 'ext.txt'), true);
  const extNode1 = atPath(proj.id, 'ext.txt');
  assert.equal(extNode1?.action, 'external_create');
  // 摘要未变化不重复写入新版本
  assert.equal(syncDiskPath(proj.id, 'ext.txt'), false);
  // 外部编辑更新内容
  fs.writeFileSync(extFilePath, 'v2', 'utf8');
  assert.equal(syncDiskPath(proj.id, 'ext.txt'), true);
  const extNode2 = atPath(proj.id, 'ext.txt');
  assert.equal(extNode2?.action, 'external_save');
  assert.notEqual(extNode2?.version, extNode1?.version);
  // 内部写入抑制窗口内忽略
  markInternalWrite(proj.id, 'ext.txt', 2000);
  fs.writeFileSync(extFilePath, 'v3-internal', 'utf8');
  assert.equal(syncDiskPath(proj.id, 'ext.txt'), false);
  // 外部删除同步标记 deleted=1
  const delFilePath = path.join(disk(proj.id), 'ext_del.txt');
  fs.writeFileSync(delFilePath, 'bye', 'utf8');
  assert.equal(syncDiskPath(proj.id, 'ext_del.txt'), true);
  fs.unlinkSync(delFilePath);
  assert.equal(syncDiskPath(proj.id, 'ext_del.txt'), true);
  assert.equal(atPath(proj.id, 'ext_del.txt'), undefined);
});