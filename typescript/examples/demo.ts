import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { demoBinding, day, id, message, otherChannel, reflectDemo } from './scenario.ts';
import { exportPage } from '../overview.ts';
import { Store } from '../store.ts';

const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'reflect-synthetic-')));
const atlas = new Store(demoBinding(workspace));
try {
  reflectDemo(atlas);
  const harbor = new Store(demoBinding(workspace, 'Harbor 文档项目', otherChannel));
  try {
    harbor.import({ source: otherChannel, from: 0, through: 201, checkedAt: '2026-12-04T10:00:00Z', gap: null,
      evidence: [message(otherChannel, 201, '文档每周一中午合并发布，直接在仓库更新。')] });
    harbor.submit(harbor.activity().batch!, [{
      action: 'set', key: '文档发布时间', value: '每周一中午', effective: '2026-12-04', base: 0,
      reason: '项目频道确认每周统一发布。', evidence: [id(201)],
    }]);
  } finally {
    harbor.close();
  }
  console.log(exportPage(atlas, day));
} finally {
  atlas.close();
}
