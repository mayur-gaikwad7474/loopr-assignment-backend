import { describe, expect, it } from 'vitest';
import { selectImages } from '../src/utils/select';
import type { ExportConfig, ImageEntry, InspectionRecord, Result } from '../src/types';

function record(seq: number, result: Result, defectType: string | null): InspectionRecord {
  const n = String(seq).padStart(4, '0');
  const images: ImageEntry[] = [
    { imageId: `img-${n}-raw`, kind: 'raw', ext: 'jpg', ref: { scheme: 'v1', path: `2026/img-${n}-raw.jpg` } },
    { imageId: `img-${n}-ann`, kind: 'annotated', ext: 'jpg', ref: { scheme: 'v1', path: `2026/img-${n}-ann.jpg` } },
  ];
  return {
    _id: `R-${n}`, tenantId: 'acme', workspaceId: 'ws-plant-1', sessionId: 'S-101', seq,
    inspectedAt: new Date('2026-11-01T09:00:00Z'), result, defectType,
    serialNumber: `SN-${1000 + seq}`, metadata: {}, images,
  };
}

const passed = record(1, 'pass', null);
const dented = record(4, 'fail', 'dent');
const scratched = record(8, 'fail', 'scratch');

const ids = (r: InspectionRecord, select: ExportConfig['select']) => selectImages(r, select).map((i) => i.imageId);

describe('selectImages', () => {
  it.each<[string, InspectionRecord, ExportConfig['select'], string[]]>([
    ['no filter: every image', passed, {}, ['img-0001-raw', 'img-0001-ann']],
    ['no filter on a fail', dented, {}, ['img-0004-raw', 'img-0004-ann']],

    ['result fail keeps a fail', dented, { results: ['fail'] }, ['img-0004-raw', 'img-0004-ann']],
    ['result fail drops a pass', passed, { results: ['fail'] }, []],
    ['result pass keeps a pass', passed, { results: ['pass'] }, ['img-0001-raw', 'img-0001-ann']],
    ['both results keep everything', passed, { results: ['pass', 'fail'] }, ['img-0001-raw', 'img-0001-ann']],

    ['kind annotated', dented, { imageKinds: ['annotated'] }, ['img-0004-ann']],
    ['kind raw', dented, { imageKinds: ['raw'] }, ['img-0004-raw']],
    ['both kinds', dented, { imageKinds: ['raw', 'annotated'] }, ['img-0004-raw', 'img-0004-ann']],

    ['defect scratch keeps a scratch', scratched, { defectTypes: ['scratch'] }, ['img-0008-raw', 'img-0008-ann']],
    ['defect scratch drops a dent', dented, { defectTypes: ['scratch'] }, []],
    ['a defect filter drops a pass (no defect)', passed, { defectTypes: ['scratch', 'dent'] }, []],
    ['defect filter with two types', dented, { defectTypes: ['scratch', 'dent'] }, ['img-0004-raw', 'img-0004-ann']],

    ['sample config A: failed + annotated', dented, { results: ['fail'], imageKinds: ['annotated'] }, ['img-0004-ann']],
    ['sample config A on a pass', passed, { results: ['fail'], imageKinds: ['annotated'] }, []],
    ['all three filters', scratched, { results: ['fail'], defectTypes: ['scratch'], imageKinds: ['raw'] }, ['img-0008-raw']],
  ])('%s', (_label, r, select, expected) => {
    expect(ids(r, select)).toEqual(expected);
  });

  it('returns the image entries unchanged, references included', () => {
    expect(selectImages(dented, { imageKinds: ['annotated'] })).toEqual([dented.images[1]]);
  });

  it('does not change the record', () => {
    const before = structuredClone(dented);
    selectImages(dented, { results: ['pass'], imageKinds: ['raw'] });
    expect(dented).toEqual(before);
  });
});
