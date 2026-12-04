import { randomUUID } from 'node:crypto';
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ReflectError } from './config.ts';
import { coverageNote } from './raft.ts';
import { utcToday, workspaceDirectory } from './store.ts';
import type { Store } from './store.ts';
import type { Evidence } from './raft.ts';

type Overview = ReturnType<Store['overview']>;
type Project = Overview['projects'][number];

const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escape = (value: string | number) => String(value).replace(/[&<>"']/g, (char) => entities[char]);
const actionLabels: Record<string, string> = { set: '更新决定', disable: '停用', revert: '撤回', observe: '观察', exception: '一次例外' };

function quotes(evidence: Evidence[]) {
  return `<details><summary>查看原话 <span>${evidence.length} 条</span></summary>
    ${evidence.map((row) => `<blockquote><p>${escape(row.text)}</p><footer>
      ${escape(row.author)} · ${escape(row.time.replace('T', ' '))}<br>
      <code>${escape(row.source)}</code> · <code>${escape(row.id)}</code>
    </footer></blockquote>`).join('')}
  </details>`;
}

function projectView(project: Project, index: number) {
  const changes = [...project.revisions, ...project.observations.filter((row) => row.action === 'exception')]
    .sort((a, b) => b.created.localeCompare(a.created)).slice(0, 8);
  return `<section class="project" id="project-${index}">
  <div class="project-heading"><h2>${escape(project.project)}</h2><span>${escape(project.conversation)}</span></div>
  <div class="columns">
    <div class="main-column">
      <h3>当前决定 <span>${project.decisions.length}</span></h3>
      ${project.decisions.map((row) => `<article class="decision">
        <div class="decision-title"><h4>${escape(row.key)}</h4><span>版本 ${row.version}</span></div>
        <p class="value">${escape(row.value ?? '')}</p>
        <p class="date"><time datetime="${escape(row.effective)}">${escape(row.effective)}</time> 起生效</p>
        <p class="reason">${escape(row.reason)}</p>${quotes(row.evidence)}
      </article>`).join('') || '<p class="muted empty">在所选日期没有有效决定。</p>'}
      <h3 class="changes-heading">最近变化</h3>
      ${changes.map((row) => `<article class="change">
        <div class="decision-title"><h4>${escape(row.key ?? '一般记录')}</h4><span>${escape(actionLabels[row.action])}${'version' in row ? ' · 版本 ' + row.version : ''}</span></div>
        <p class="date">${'effective' in row ? '生效 ' + escape(String(row.effective)) : '记录 ' + escape(row.created.slice(0, 10))}</p>
        ${'value' in row && row.value ? `<p class="change-value">${escape(String(row.value))}</p>` : ''}
        <p class="reason">${escape(row.reason)}</p>${quotes(row.evidence)}
      </article>`).join('') || '<p class="muted empty">暂无变化。</p>'}
    </div>
    <aside>
      <h3>整理覆盖</h3><p class="coverage">${coverageNote}</p>
      ${project.sources.map((row) => `<div class="source">
        <code>${escape(row.source)}</code>
        <p class="${row.gap ? 'gap' : 'muted'}">${row.gap ? '读取有缺口' : row.fetched > row.judged ? '有待判断消息' : '已整理'}</p>
        ${row.checked_at ? `<p class="muted">最近检查 ${escape(row.checked_at.slice(0, 16).replace('T', ' '))} UTC</p>` : ''}
        ${row.judged_at ? `<p class="muted">最近整理 ${escape(row.judged_at.slice(0, 16).replace('T', ' '))} UTC</p>` : ''}
        ${row.gap ? `<p class="muted">${escape(row.gap)}</p>` : ''}
      </div>`).join('') || '<p class="muted empty">尚未读取来源。</p>'}
    </aside>
  </div>
</section>`;
}

export function render(snapshot: Overview, day: string) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none';">
<title>Agent 记忆总览</title>
<style>
:root{color-scheme:light;--canvas:#f7f7f2;--surface:#fff;--ink:#182a26;--muted:#53655e;--accent:#166450;--line:#d9e2db;--tint:#eaf3ed;--space:24px}
*{box-sizing:border-box}html{scroll-padding-top:20px}body{margin:0;background:var(--canvas);color:var(--ink);font:15px/1.6 system-ui,"PingFang SC","Microsoft YaHei",sans-serif;overflow-wrap:anywhere}
header{background:var(--surface);border-bottom:1px solid var(--line)}.top,main{max-width:1180px;margin:auto;padding-inline:clamp(18px,4vw,48px)}.top{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:76px}
h1,h2,h3,h4,p{margin:0}h1{font-size:22px;letter-spacing:-.025em}h2{font-size:clamp(25px,4vw,36px);line-height:1.15;letter-spacing:-.035em}h3{font-size:17px;margin-bottom:12px}h3 span,.decision-title span{font-size:13px;font-variant-numeric:tabular-nums;color:var(--muted);font-weight:500}.snapshot{color:var(--muted);font-size:13px}
main{padding-block:38px 72px}nav{display:flex;gap:8px 18px;flex-wrap:wrap;margin-bottom:26px}a,summary{color:var(--accent);font-weight:650}a:focus-visible,summary:focus-visible{outline:2px solid var(--accent);outline-offset:3px}
.project+.project{margin-top:52px}.project-heading{display:flex;align-items:baseline;flex-wrap:wrap;gap:8px 14px;margin-bottom:24px}.project-heading span{font-size:14px;color:var(--muted)}
.columns{display:grid;grid-template-columns:minmax(0,2.35fr) minmax(0,1fr);align-items:start;gap:24px}.main-column,aside{min-width:0}
.decision,.change{padding:18px var(--space);background:var(--surface);border-bottom:1px solid var(--line)}.decision:first-of-type{border-radius:10px 10px 0 0}.decision .value{font-size:20px;font-weight:700;line-height:1.4;margin-top:8px;white-space:pre-wrap}
.decision-title{display:flex;justify-content:space-between;gap:8px 16px;align-items:baseline;flex-wrap:wrap}.decision-title h4{font-size:15px}.date,.reason{color:var(--muted)}.date{font-size:13px;margin-top:4px}.reason{margin-top:8px;white-space:pre-wrap}
.changes-heading{margin-top:30px}.change-value{font-weight:650;margin-top:6px;white-space:pre-wrap}
aside{padding:20px;background:var(--tint);border-radius:10px}.coverage,.muted{color:var(--muted)}.coverage,.source p,.gap{font-size:13px}.source{border-top:1px solid #cadbd2;margin-top:14px;padding-top:12px}.source code{font-weight:650}.gap{color:#8b4525;font-weight:650}
details{margin-top:8px}summary{cursor:pointer;width:fit-content;min-height:36px;padding:5px 0}summary span{margin-left:6px;font-size:13px;font-weight:500;color:var(--muted)}
blockquote{margin:8px 0 12px;padding:10px 14px;border-left:3px solid var(--accent);background:var(--canvas)}blockquote p{white-space:pre-wrap}blockquote footer{color:var(--muted);font-size:13px;margin-top:8px}code{font:13px ui-monospace,monospace}
.empty{padding:12px 0}@media(max-width:720px){:root{--space:16px}.columns{grid-template-columns:minmax(0,1fr)}.top{min-height:66px;align-items:baseline;padding-block:14px}.snapshot{max-width:105px;text-align:right}main{padding-top:26px}}
</style></head><body>
<header><div class="top"><h1>Agent 记忆总览</h1><p class="snapshot"><time datetime="${escape(day)}">${escape(day)}</time> · UTC 快照</p></div></header>
<main>${snapshot.projects.length > 1 ? '<nav aria-label="项目">' + snapshot.projects.map((project, index) =>
    `<a href="#project-${index}">${escape(project.project)}</a>`).join('') + '</nav>' : ''}
${snapshot.projects.map(projectView).join('')}</main></body></html>`;
}

export function exportPage(store: Store, day = utcToday()) {
  const dir = workspaceDirectory(store.binding.workspace, 'artifacts', 'memory-overview');
  const target = join(dir, 'index.html');
  const snapshot = store.overview(day);
  const temp = join(dir, '.' + randomUUID() + '.html');
  try {
    writeFileSync(temp, render(snapshot, day), { mode: 0o600, flag: 'wx' });
    store.transaction(() => {
      if (store.generation() !== snapshot.generation) {
        throw new ReflectError('EXPORT_STALE', 'Memory changed during export. Run export again.');
      }
      renameSync(temp, target);
    });
    return target;
  } finally {
    rmSync(temp, { force: true });
  }
}

export function exportStatus(store: Store) {
  try {
    return { path: exportPage(store) };
  } catch (error) {
    return { error: error instanceof ReflectError ? error.code : 'EXPORT_FAILED',
      recovery: 'Run the CLI export command to rebuild from the committed database.' };
  }
}
