import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import multer from 'multer';
import { runTransaction } from '../db.js';
import { isLocalExplorerAllowed } from '../security/access.js';
import { isConversationBusy, expirePendingToolCalls } from '../services/chat.js';
import { deleteDraftFile, getDraftFile, removeConversationWorkspaceDir } from '../services/files.js';
import {
  clearProjectMcpLogs,
  getProjectMcpConfig,
  getProjectMcpLogDetail,
  listProjectMcpLogs,
  updateProjectMcpConfig,
} from '../services/projectMcp.js';
import { browse, editText, workspaceTools } from '../services/workspaceTools.js';
import { all, atPath, byId, changes, checkVersion, copyNode, disk, ensureDirChain, fail, history, importTemplate, isEditableMime, MAX_WORKSPACE_FILE_BYTES, mutate, nodes, one, permissions, publicNode, rollbackBatch, run, snapshot,
  template, templateBytes, uid, uniquePath, validPath, validateBytes } from '../services/workspace.js';
import { requireSameOriginAndCsrf, requireWebAuth } from './middleware.js';

const workspaceUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_WORKSPACE_FILE_BYTES, files: 1 },
});

const router = express.Router();
router.use(requireWebAuth, requireSameOriginAndCsrf);

function project(id) {
  const row = one(`SELECT p.*, (SELECT COUNT(*) FROM conversations WHERE project_id=p.id AND deleted_at IS NULL) AS chats,
    (SELECT COUNT(*) FROM workspace_nodes WHERE space=p.id AND kind='file') AS files FROM projects p WHERE id=?`, id);
  if (!row) fail('not_found', '项目不存在');
  return row;
}

function access(space, write) {
  if (one('SELECT id FROM projects WHERE id=?', space)) return;
  const chat = one('SELECT * FROM conversations WHERE id=? AND project_id IS NULL AND deleted_at IS NULL', space);
  if (!chat) fail('not_found', '空间不存在');
  if (write && (chat.read_only || chat.source === 'siri')) fail('permission_denied', '只读空间');
}

router.get('/projects', (req, res) => res.json({ projects: all('SELECT * FROM projects ORDER BY created_at DESC') }));
router.get('/projects/:id', (req, res) => res.json(project(req.params.id)));
router.post('/projects', saveProject);
router.patch('/projects/:id', saveProject);
function saveProject(req, res) {
  const existing = req.params.id && project(req.params.id);
  const id = existing?.id || randomUUID();
  const {
    name = existing?.name,
    permission = existing?.permission || 'write',
    description = existing?.description || '',
    agent,
    version,
  } = req.body;
  if (typeof name !== 'string' || !name.trim() || name.length > 80 || !permissions.includes(permission)) fail('invalid_input', '项目名称或权限无效');
  if (typeof description !== 'string' || description.length > 20_000) fail('invalid_input', '项目介绍需为文本且不超过 20000 字');
  if (existing) {
    run('UPDATE projects SET name=?,permission=?,description=? WHERE id=?', name.trim(), permission, description, id);
    expirePendingToolCalls();
  } else {
    const created = [];
    try {
      runTransaction(() => {
        run('INSERT INTO projects(id,name,permission,description,created_at) VALUES(?,?,?,?,?)', id, name.trim(), permission, description, Date.now());
        if (agent) importTemplate(id, agent, version, false, created);
      });
    } catch (error) {
      rollbackBatch(created);
      throw error;
    }
  }
  res.json(project(id));
}

router.delete('/projects/:id', (req, res) => {
  const { id } = project(req.params.id);
  if (all('SELECT id FROM conversations WHERE project_id=?', id).some(row => isConversationBusy(row.id))) fail('busy', '请先停止项目中正在运行的聊天');
  runTransaction(() => {
    run('DELETE FROM conversations WHERE project_id=?', id);
    run('DELETE FROM workspace_nodes WHERE space=?', id);
    run('DELETE FROM projects WHERE id=?', id);
  });
  changes.emit('change', { space: id, action: 'removed' });
  removeConversationWorkspaceDir(id);
  res.json({ ok: true });
});

// 项目独立 MCP Server 配置与远程调用记录（受网页认证与 CSRF 保护）
router.get('/projects/:id/mcp', (req, res) => {
  project(req.params.id);
  res.setHeader('Cache-Control', 'no-store, private');
  res.json(getProjectMcpConfig(req.params.id, req));
});

router.put('/projects/:id/mcp', (req, res) => {
  project(req.params.id);
  res.setHeader('Cache-Control', 'no-store, private');
  try {
    const updated = updateProjectMcpConfig(req.params.id, req.body || {}, req);
    res.json(updated);
  } catch (err) {
    res.status(err?.status || 400).json({ error: err?.message || '保存 MCP 配置失败' });
  }
});

router.get('/projects/:id/mcp/logs', (req, res) => {
  project(req.params.id);
  res.setHeader('Cache-Control', 'no-store, private');
  const logs = listProjectMcpLogs(req.params.id, {
    limit: req.query.limit,
    before: req.query.before,
    tool: typeof req.query.tool === 'string' ? req.query.tool.trim() : '',
  });
  res.json({ logs });
});

router.get('/projects/:id/mcp/logs/:logId', (req, res) => {
  project(req.params.id);
  res.setHeader('Cache-Control', 'no-store, private');
  const detail = getProjectMcpLogDetail(req.params.id, req.params.logId);
  if (!detail) fail('not_found', '操作记录不存在');
  res.json(detail);
});

router.delete('/projects/:id/mcp/logs', (req, res) => {
  project(req.params.id);
  res.setHeader('Cache-Control', 'no-store, private');
  const removed = clearProjectMcpLogs(req.params.id);
  res.json({ ok: true, removed });
});

router.get('/settings/agents/:id/template', (req, res) => res.json(template(req.params.id)));
router.put('/settings/agents/:id/template', (req, res) => {
  const { entries, version } = req.body;
  checkVersion(template(req.params.id), version);
  if (!Array.isArray(entries) || entries.length > 200) fail('limit_exceeded', '模板最多 200 项');
  const seen = new Map([['.', 'dir']]);
  const clean = entries.sort((left, right) => left.path.length - right.path.length).map(entry => {
    const name = validPath(entry.path);
    if (seen.has(name) || seen.get(path.posix.dirname(name)) !== 'dir') fail('invalid_path', `重复路径或缺少上级目录：${name}`);
    seen.set(name, entry.kind);
    if (entry.kind === 'dir') return { path: name, kind: 'dir' };
    const bytes = templateBytes(entry);
    const mime = validateBytes(name, bytes);
    return { path: name, kind: 'file', ...(mime.startsWith('image/') ? { base64: bytes.toString('base64') } : { content: bytes.toString() }) };
  });
  run('INSERT OR REPLACE INTO workspace_templates VALUES(?,?,?)', req.params.id, uid('tpl'), JSON.stringify(clean));
  res.json(template(req.params.id));
});

router.get('/workspaces', (req, res) => res.json({
  spaces: all(`SELECT p.id, p.name, 1 AS project, 0 AS readOnly
    FROM projects p
    WHERE EXISTS (SELECT 1 FROM workspace_nodes n WHERE n.space = p.id AND n.deleted = 0 AND n.kind = 'file')
    UNION ALL
    SELECT c.id, c.title, 0 AS project, c.read_only OR c.source = 'siri' AS readOnly
    FROM conversations c
    WHERE c.project_id IS NULL AND c.deleted_at IS NULL
      AND EXISTS (SELECT 1 FROM workspace_nodes n WHERE n.space = c.id AND n.deleted = 0 AND n.kind = 'file')`),
}));
router.use('/workspaces/:space', (req, res, next) => { access(req.params.space, req.method !== 'GET'); next(); });
router.get('/workspaces/:space/search', (req, res) => {
  const query = String(req.query.q || '');
  if (!query || query.length > 256) fail('invalid_input', '请输入 1 至 256 字符');
  res.json(browse(req.params.space, 'workspace_search', { path: '', query, cursor: Number(req.query.cursor) || 0 },
    node => ({ nodeId: node.id, version: node.version })));
});
router.get('/workspaces/:space/preview/:id', (req, res) => {
  const { space, id } = req.params;
  const call = one(`SELECT t.* FROM tool_calls t JOIN conversations c ON t.conversation_id=c.id
    WHERE t.id=? AND COALESCE(c.project_id,c.id)=? AND t.service_id='workspace' AND t.state='pending' AND t.expires_at>?`, id, space, Date.now());
  if (!call || !workspaceTools(call.conversation_id).some(tool => tool.tool_id === call.tool_id && tool.write)) fail('permission_denied', '确认已失效');
  const args = JSON.parse(call.args_json);
  const node = atPath(space, args.path);
  let original = '';
  if (call.tool_name === 'workspace_edit' || call.tool_name === 'workspace_delete') {
    if (!node) fail('not_found', '文件不存在');
    if (node.kind !== 'file' || !isEditableMime(node.mime)) fail('invalid_format', '仅文本可比较');
    original = fs.readFileSync(snapshot(node).filePath, 'utf8');
  } else if (call.tool_name !== 'workspace_write') fail('invalid_format', '该操作不支持差异预览');
  else if (node) fail('already_exists', '文件已存在');
  const modified = args.edits ? editText(original, args.edits) : args.content || '';
  res.json({ original, modified });
});
router.post('/workspaces/:space/import-template', (req, res) => {
  const { agent, version, rename } = req.body;
  res.json({ skipped: importTemplate(req.params.space, agent, version, rename === true) });
});
router.get('/workspaces/:space/nodes', (req, res) => {
  const { space } = req.params;
  const { parent_id, q, cursor } = req.query;
  const parent = parent_id && byId(parent_id);
  if (parent_id && (parent?.space !== space || parent.kind !== 'dir')) fail('not_found', '无效目录');
  const start = Math.max(0, Number(cursor) || 0);
  const rows = nodes(space).filter(row => (parent_id === undefined || path.posix.dirname(row.path) === (parent?.path || '.')) &&
    (!q || row.path.toLowerCase().includes(String(q).toLowerCase())));
  res.json({ nodes: rows.slice(start, start + 200).map(publicNode), cursor: rows.length > start + 200 ? start + 200 : null });
});
router.post('/workspaces/:space/upload', (req, res, next) => {
  workspaceUpload.single('file')(req, res, (err) => {
    if (err) {
      res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? '单个文件不能超过 50 MB' : '上传失败' });
      return;
    }
    if (!req.file) {
      res.status(400).json({ error: '未收到文件内容' });
      return;
    }
    let originalName = req.file.originalname || 'file';
    try {
      const decoded = Buffer.from(originalName, 'latin1').toString('utf8');
      if (decoded && !decoded.includes('\uFFFD')) originalName = decoded;
    } catch {
      // 保留原名
    }
    try {
      const space = req.params.space;
      const rawPath = String(req.body?.path || originalName).replace(/\\/g, '/').replace(/^\/+/, '');
      const cleanPath = validPath(rawPath);
      const parent = path.posix.dirname(cleanPath);
      const created = [];
      let result;
      try {
        result = runTransaction(() => {
          if (parent !== '.') ensureDirChain(space, parent, { action: 'upload' }, created);
          const finalPath = uniquePath(space, cleanPath);
          return mutate(space, { action: 'create', path: finalPath, bytes: req.file.buffer }, { action: 'upload' }, created);
        });
      } catch (innerErr) {
        rollbackBatch(created);
        throw innerErr;
      }
      res.json(publicNode(result));
    } catch (uploadErr) {
      next(uploadErr);
    }
  });
});
router.post('/workspaces/:space/copy', (req, res) => {
  const { id, targetDir = '' } = req.body || {};
  res.json(publicNode(copyNode(req.params.space, id, targetDir)));
});
router.post('/workspaces/:space/reveal', (req, res) => {
  // 调用 explorer.exe 前再次严格校验平台、代理头与本机真实 TCP IP（仅环回与本机网卡 IP 允许）
  if (!isLocalExplorerAllowed(req)) {
    fail('permission_denied', '仅支持在运行服务的 Windows 本机访问时打开资源管理器');
  }
  const space = req.params.space;
  const nodeId = typeof req.body?.id === 'string' && req.body.id ? req.body.id : '';
  let targetPath;
  let selectFile = false;
  if (nodeId) {
    const node = byId(nodeId);
    if (!node || node.space !== space || node.deleted) fail('not_found', '文件或目录不存在');
    targetPath = disk(space, node.path);
    selectFile = node.kind === 'file';
  } else {
    targetPath = disk(space);
    if (!fs.existsSync(targetPath)) {
      if (one('SELECT id FROM projects WHERE id=?', space)) {
        fs.mkdirSync(targetPath, { recursive: true });
      } else {
        fail('not_found', '工作目录尚未创建');
      }
    }
  }
  if (!fs.existsSync(targetPath)) fail('not_found', '目标路径不存在于磁盘');
  try {
    const args = selectFile ? ['/select,', targetPath] : [targetPath];
    const child = spawn('explorer.exe', args, { detached: true, stdio: 'ignore', shell: false });
    child.on('error', () => {});
    child.unref();
    res.json({ ok: true });
  } catch {
    fail('io_error', '无法启动资源管理器');
  }
});
router.post('/workspaces/:space/nodes', (req, res) => {
  const { space } = req.params;
  const { kind, content = '', draftId } = req.body;
  const draft = draftId && getDraftFile(draftId);
  if (draftId && !draft) fail('not_found', '上传已过期');
  const name = draft ? uniquePath(space, req.body.path) : req.body.path;
  const result = mutate(space, { action: kind === 'dir' ? 'mkdir' : 'create', path: name, content, bytes: draft ? fs.readFileSync(draft.filePath) : undefined }, draft ? { action: 'upload' } : {});
  if (draft) deleteDraftFile(draftId);
  res.json(publicNode(result));
});
for (const [method, suffix, action] of [['patch', '', 'move'], ['delete', '', 'trash'], ['post', '/restore', 'restore']]) {
  router[method](`/workspaces/:space/nodes/:id${suffix}`, (req, res) => {
    res.json(publicNode(mutate(req.params.space, { action, id: req.params.id, path: req.body?.path, expectedVersion: req.body?.expectedVersion, recursive: Boolean(req.body?.recursive) })));
  });
}
router.get('/files/:id/history', (req, res) => {
  const node = byId(req.params.id);
  if (!node) fail('not_found', '文件不存在');
  access(node.space, false);
  res.json({ entries: history(node, req.query.cursor) });
});
for (const [method, suffix, action] of [['put', 'content', 'save'], ['post', 'revert', 'revert']]) {
  router[method](`/files/:id/${suffix}`, (req, res) => {
    const node = byId(req.params.id);
    if (!node) fail('not_found', '文件不存在');
    access(node.space, true);
    const { content, expectedVersion, sourceVersion } = req.body;
    res.json(publicNode(mutate(node.space, { action, id: node.id, content, expectedVersion, sourceVersion })));
  });
}
router.use((error, req, res, next) => {
  const issue = error.issue;
  const status = { version_conflict: 409, already_exists: 409, busy: 409, permission_denied: 403, not_found: 404 }[issue?.code];
  res.status(status || (issue ? 400 : 500)).json({ ...issue, error: issue?.message || '资料空间操作失败' });
});
export default router;