import { afterEach, describe, expect, test } from 'bun:test';
import { appendFileSync, rmSync, writeFileSync } from 'node:fs';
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

const ingested = async (): Promise<{ world: World; relPath: string }> => {
  const world = makeWorld();
  worlds.push(world);
  await initLibrary(world);
  await addPhoto(world, 'DCIM/a.jpg', {
    DateTimeOriginal: '2024:03:05 10:20:30',
    Make: 'FUJIFILM',
    Model: 'X100V',
  });
  await addPhoto(world, 'DCIM/b.jpg', {
    DateTimeOriginal: '2024:03:06 09:00:00',
  });
  await runIn(world, [
    'ingest',
    join(world.srcRoot, 'DCIM'),
    '--dest',
    world.library,
    '--yes',
  ]);
  const trace = text(await runIn(world, ['trace', 'a.jpg']));
  const relPath = /ライブラリに保存 {2}(\S+)/.exec(trace)?.[1] ?? '';
  return { world, relPath };
};

describe('audit', () => {
  test('取り込み直後: 概要・実体・台帳・データの質を出す(検査がまだなので、注意 1 項目)', async () => {
    const { world } = await ingested();
    const result = await runIn(world, ['audit']);
    const out = text(result);
    expect(out).toContain('監査レポート [注意 1 項目]');
    expect(out).toContain('ファイル: 2 件(写真 2 / 動画 0 / RAW 0)');
    expect(out).toContain('撮影の期間: 2024-03-05 〜 2024-03-06');
    expect(out).toContain('実体の照合(存在とサイズ。--deep でハッシュまで)');
    expect(out).toContain('欠落: 0 件');
    expect(out).toContain('同じ内容を 2 か所以上に置いている: 0 件');
    expect(out).toContain('日付の取得元: EXIF から');
    expect(out).toContain('よく使ったカメラ: FUJIFILM X100V(1)');
    expect(out).toContain('最後の検査: まだ、一度もありません');
    expect(result.code).toBe(EXIT_CODES.completedWithErrors);
  });

  test('検査のあとなら、問題なし(終了コード 0)', async () => {
    const { world } = await ingested();
    await runIn(world, ['verify', '--library', world.library]);
    const result = await runIn(world, ['audit']);
    expect(text(result)).toContain('監査レポート [問題なし]');
    expect(text(result)).toContain('最後の検査: #2');
    expect(result.code).toBe(EXIT_CODES.ok);
  });

  test('欠落・サイズ違い・未登録を見つけて、問題のファイルに出す(終了コード 1)', async () => {
    const { world, relPath } = await ingested();
    appendFileSync(join(world.library, relPath), 'x');
    writeFileSync(join(world.library, 'stray.jpg'), 'stray');
    const result = await runIn(world, ['audit']);
    const out = text(result);
    expect(out).toContain('サイズが違う: 1 件');
    expect(out).toContain('台帳にないファイル: 1 件');
    expect(out).toContain('stray.jpg: 台帳にありません');
    expect(out).toContain('問題 1 項目');
    expect(result.code).toBe(EXIT_CODES.completedWithErrors);

    rmSync(join(world.library, relPath));
    expect(text(await runIn(world, ['audit']))).toContain('欠落: 1 件');
  });

  test('--deep は、ハッシュまで照合する(中身だけ変えた同じサイズの書き換えも見つける)', async () => {
    const { world, relPath } = await ingested();
    const path = join(world.library, relPath);
    const original = await Bun.file(path).bytes();
    const changed = original.slice();
    changed[changed.length - 1] = (changed[changed.length - 1] ?? 0) ^ 0xff;
    writeFileSync(path, changed);
    expect(text(await runIn(world, ['audit']))).not.toContain('中身が違う');
    const result = await runIn(world, ['audit', '--deep']);
    expect(text(result)).toContain('中身が違う: 1 件');
    expect(text(result)).toContain('ハッシュが違います');
    expect(result.code).toBe(EXIT_CODES.completedWithErrors);
  });

  test('--sample は、--deep と一緒でなければ、断る', async () => {
    const { world } = await ingested();
    const result = await runIn(world, ['audit', '--sample', '10%']);
    expect(result.code).toBe(EXIT_CODES.failed);
    expect(result.stderr.join('\n')).toContain('--deep と一緒に');
  });
});
