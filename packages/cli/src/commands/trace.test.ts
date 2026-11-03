import { afterEach, describe, expect, test } from 'bun:test';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT_CODES } from '../exit-codes.ts';
import {
  addPhoto,
  initLibrary,
  installExifWriter,
  makeWorld,
  runIn,
  type World,
} from '../ingest/test-support.ts';

installExifWriter();

const worlds: World[] = [];
afterEach(() => {
  for (const world of worlds.splice(0)) world.cleanup();
});

const text = (result: { stdout: string[] }): string => result.stdout.join('\n');

/** 同じ写真を 2 か所に置いて、取り込んだライブラリ(片方は、重複でスキップされる) */
const ingested = async (): Promise<World> => {
  const world = makeWorld();
  worlds.push(world);
  await initLibrary(world);
  const tags = {
    DateTimeOriginal: '2024:03:05 10:20:30',
    ImageDescription: 'same',
  };
  await addPhoto(world, 'DCIM/a.jpg', tags);
  await addPhoto(world, 'DCIM/b.jpg', tags);
  const result = await runIn(world, [
    'ingest',
    join(world.srcRoot, 'DCIM'),
    '--dest',
    world.library,
    '--yes',
  ]);
  expect(result.code).toBe(EXIT_CODES.ok);
  return world;
};

describe('trace', () => {
  test('取り込み元のファイル名で、来歴(撮影・発見・重複・保存)をたどる', async () => {
    const world = await ingested();
    const result = await runIn(world, ['trace', 'a.jpg']);
    const out = text(result);
    expect(result.code).toBe(EXIT_CODES.ok);
    expect(out).toContain('来歴: 2024/03/');
    expect(out).toContain('2024-03-05 10:20:30  撮影(EXIF・日時まで)');
    expect(out).toContain('取り込み元で発見');
    expect(out).toContain('Source:DCIM/a.jpg');
    expect(out).toContain('Source:DCIM/b.jpg');
    expect(out).toContain('同じ内容を検出');
    expect(out).toContain('ライブラリに保存');
    expect(out).toContain('あります(台帳と、サイズが一致)');
  });

  test('ハッシュの先頭でも探せる。--deep は、ハッシュまで照合する', async () => {
    const world = await ingested();
    const first = text(await runIn(world, ['trace', 'a.jpg']));
    const hash = /sha256:([0-9a-f]{64})/.exec(first)?.[1] ?? '';
    expect(hash).toHaveLength(64);
    const result = await runIn(world, ['trace', hash.slice(0, 8), '--deep']);
    expect(result.code).toBe(EXIT_CODES.ok);
    expect(text(result)).toContain('あります(ハッシュも一致)');
  });

  test('実体が書き換わっていれば、--deep で見つけて、終了コード 1', async () => {
    const world = await ingested();
    const first = text(await runIn(world, ['trace', 'a.jpg']));
    const relPath = /ライブラリに保存 {2}(\S+)/.exec(first)?.[1] ?? '';
    appendFileSync(join(world.library, relPath), 'x');
    const quick = await runIn(world, ['trace', 'a.jpg']);
    expect(quick.code).toBe(EXIT_CODES.completedWithErrors);
    expect(text(quick)).toContain('サイズが、台帳と違います');
  });

  test('見つからない・指定がない・候補が複数のときは、わかる言葉で止まる', async () => {
    const world = await ingested();
    const none = await runIn(world, ['trace', 'nothing-here.jpg']);
    expect(none.code).toBe(EXIT_CODES.failed);
    expect(none.stderr.join('\n')).toContain('合うファイルがありません');

    const missing = await runIn(world, ['trace']);
    expect(missing.code).toBe(EXIT_CODES.failed);
    expect(missing.stderr.join('\n')).toContain('調べるファイルを、指定');

    await addPhoto(world, 'DCIM2/c.jpg', { ImageDescription: 'other' });
    await runIn(world, [
      'ingest',
      join(world.srcRoot, 'DCIM2'),
      '--dest',
      world.library,
      '--yes',
    ]);
    const many = await runIn(world, ['trace', '.jpg']);
    expect(many.code).toBe(EXIT_CODES.failed);
    expect(many.stderr.join('\n')).toContain('合うファイルが 2 件');
  });
});
